// Release-packaging tests: the build config split, the image's runtime contract, the package
// identity, and the third-party licence obligations. Sibling of src/secrets/packaging.test.ts (which
// owns compose env DELIVERY); this file owns everything that decides what the PUBLISHED artefact is.
//
// Like its sibling, everything here reads the real files as TEXT — no YAML/JSON5 parser, no new
// dependency — and every slice is guarded so it cannot pass vacuously against an empty string. The
// defects these cover are all invisible to runtime tests: they live in the packaging, and the first
// time you learn about them is when a stranger runs `docker run` or reads a licence file that is not
// there.

import { describe, it, expect, afterEach, vi, type MockInstance } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRestApp, defaultStaticDir, type RestDeps } from "./rest/index.js";

/** Repo root, resolved from this module so the tsc probe below does not depend on the cwd. */
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

const read = (rel: string): string => readFileSync(new URL("../" + rel, import.meta.url), "utf8");

const rootTsconfig = read("tsconfig.json");
const buildTsconfig = read("tsconfig.build.json");
const dockerfile = read("Dockerfile");
const pkg = JSON.parse(read("package.json")) as Record<string, unknown>;
const consolePkg = JSON.parse(read("apps/web/package.json")) as Record<string, unknown>;
const notices = read("THIRD-PARTY-NOTICES.md");

/** Strip `//` line comments so a rule cannot be satisfied by a commented-out or documented example. */
function jsoncBody(text: string): string {
  return text
    .split("\n")
    .filter((l) => !/^\s*\/\//.test(l))
    .join("\n");
}

describe("build config: the emit narrows, the CHECK stays wide", () => {
  // The trap this whole split exists for: putting the excludes in tsconfig.json would keep test code
  // out of dist/ AND silently stop type-checking 147 files, because `npm run typecheck`, CI and
  // .claude/hooks/typecheck.sh all run against the root config. The loss would be invisible — vitest
  // resolves those files itself, so the suite stays green while nothing checks their types.
  it("the ROOT tsconfig still includes src wholesale and excludes nothing", () => {
    const body = jsoncBody(rootTsconfig);
    expect(body).toContain('"include": ["src"]'); // guard: this is the config we think it is
    expect(body).not.toMatch(/"exclude"\s*:/);
  });

  it("the BUILD tsconfig extends the root one and keeps every test shape out of the emit", () => {
    const body = jsoncBody(buildTsconfig);
    expect(body).toMatch(/"extends"\s*:\s*"\.\/tsconfig\.json"/); // inherits every compilerOption
    for (const pattern of ["*.test.ts", "*.fixtures.ts", "*.conformance.ts"]) {
      expect(body).toContain(pattern);
    }
    // The barrel + the Vitest-importing harness. `exclude` does NOT stop tsc emitting a file that an
    // INCLUDED file imports, so excluding conformance.ts alone is not enough — the barrel re-exports
    // it and would drag it back into dist/, where `import "vitest"` can only throw (the runner image
    // installs with --omit=dev). Both names must be here or the exclusion is decorative.
    expect(body).toContain("src/sdk/conformance.ts");
    expect(body).toContain("src/sdk/index.ts");
  });

  // THE AUTHORITATIVE WITNESS. Everything else in this describe matches TEXT in a config file, and
  // text is not the property that matters — what matters is which files the compiler actually pulls
  // into the build program, and `exclude` does not decide that alone. `exclude` only removes files
  // from the `include` GLOB; any file an included file IMPORTS is pulled back in and emitted anyway.
  //
  // Demonstrated, not theorised: adding `import type { Connector } from "../sdk/index.js"` to one
  // connector — the exact import src/sdk/README.md used to document — re-emits BOTH dist/sdk/index.js
  // and dist/sdk/conformance.js, and the latter `import`s "vitest", which the runner image does not
  // install. Every text assertion above stayed green through that, and `npm run typecheck` too. Only
  // asking the compiler for its file list catches it, so that is what this does.
  it("the build PROGRAM contains no test, fixture, conformance or sdk-barrel input", () => {
    const listed = execFileSync(
      path.join(REPO_ROOT, "node_modules", ".bin", "tsc"),
      ["-p", "tsconfig.build.json", "--listFilesOnly"],
      { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    )
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    const srcRoot = path.join(REPO_ROOT, "src") + path.sep;
    const ours = listed.filter((f) => f.startsWith(srcRoot)).map((f) => f.slice(REPO_ROOT.length));

    // Guard: a program that somehow listed nothing of ours would pass every filter below vacuously.
    expect(ours.length).toBeGreaterThan(50);
    expect(ours).toContain(path.join("src", "index.ts")); // the real entrypoint is in there
    expect(ours).toContain(path.join("src", "sdk", "contract.ts")); // …and the types connectors need

    const forbidden = ours.filter(
      (f) =>
        /\.(test|fixtures|conformance)\.ts$/.test(f) ||
        f === path.join("src", "sdk", "index.ts") ||
        f === path.join("src", "sdk", "conformance.ts"),
    );
    expect(forbidden).toEqual([]);
  }, 120_000);

  it("the SDK README tells connector authors to import the contract, not the barrel", () => {
    // The doc is the upstream of the defect above: it used to show `../sdk/index.js` for a
    // connector's own types, which is exactly the import that drags the Vitest harness into dist/.
    // The program assertion catches anyone who follows bad advice; this keeps the advice good.
    const readme = readFileSync(new URL("./sdk/README.md", import.meta.url), "utf8");
    expect(readme).toContain("../sdk/contract.js");
    expect(readme).toContain("Never import `sdk/index.js` from a file that ships");
  });

  it("`npm run build` compiles the BUILD config while `npm run typecheck` checks the root one", () => {
    const scripts = pkg.scripts as Record<string, string>;
    expect(scripts.build).toContain("tsconfig.build.json");
    // typecheck must NOT name the build config — that would re-open the hole from the other side.
    expect(scripts.typecheck).not.toContain("tsconfig.build.json");
    expect(scripts.typecheck).toContain("--noEmit");
  });
});

describe("Dockerfile: what a bare `docker run` gets", () => {
  it("is the real multi-stage build (guard)", () => {
    expect(dockerfile).toContain("AS builder");
    expect(dockerfile).toContain("AS runner");
  });

  it("copies BOTH tsconfigs into the builder — the build config extends the root one", () => {
    // Copying only tsconfig.build.json fails the image build outright ("File not found: tsconfig.json"),
    // but copying only tsconfig.json fails it just as hard, and a `COPY tsconfig*.json` that someone
    // later narrows would ship test code again. Assert both names reach the builder.
    const copies = dockerfile.match(/^COPY .*tsconfig.*$/gm)?.join("\n") ?? "";
    expect(copies).toContain("tsconfig.json");
    expect(copies).toContain("tsconfig.build.json");
  });

  it("binds 0.0.0.0 INSIDE the container for both edges", () => {
    // src/bootstrap.ts defaults REST_HOST to 127.0.0.1 and that is right for `npm start` on a laptop.
    // Inside a container it means container-loopback, so `docker run -p 8787:8787` reaches nothing and
    // the Console times out silently. Safety is the HOST publish (compose publishes on 127.0.0.1),
    // never the in-container bind. Anchored to ENV lines so a mention in a comment cannot satisfy it.
    expect(dockerfile).toMatch(/^ENV REST_HOST=0\.0\.0\.0\s*$/m);
    expect(dockerfile).toMatch(/^ENV MCP_HTTP_HOST=0\.0\.0\.0\s*$/m);
  });

  it("carries the OCI labels GHCR needs to link, license and describe the package", () => {
    // Without `source` the published package is not linked to its repository: it defaults to private
    // and renders no README. `licenses` must match LICENSE and both package.json files.
    expect(dockerfile).toContain("org.opencontainers.image.source=");
    expect(dockerfile).toContain("https://github.com/getpostern/postern");
    expect(dockerfile).toContain('org.opencontainers.image.licenses="Apache-2.0"');
    expect(dockerfile).toContain("org.opencontainers.image.description=");
  });

  it("the entrypoint starts the server directly — no racing pre-boot migrate step", () => {
    const entrypoint = dockerfile.match(/^ENTRYPOINT .*$/m)?.[0] ?? "";
    expect(entrypoint).toContain("dist/index.js"); // guard: we found the real line
    // `node dist/db/migrate.js && …` opened ONE pg.Client with no retry, so any gap before Postgres
    // accepted TCP killed the container on a race the server itself survives: src/index.ts runs
    // awaitDbReady() (retrying) and THEN runMigrations(), fail-closed, before any edge serves.
    expect(entrypoint).not.toContain("migrate");
  });
});

// This block guards PROSE, which is unusual, and it is here because the prose IS the control. The
// image binds 0.0.0.0 inside the container — correct, and non-negotiable, since a container-loopback
// bind makes every port mapping reach nothing. That makes `docker run -p 8787:8787` a command that
// works, and the addressless form publishes on every interface. Port 8787 carries onboarding, audit
// and agent-key minting with NO per-request authentication behind a Host-header allowlist that a
// client can simply satisfy, so the publish address is the entire boundary. Nothing in code can
// enforce how someone runs the image; the only available control is telling them, unmissably, in the
// two files they read. If that text goes, the control goes, and these assertions are what notices.
describe("the image says how to publish it safely", () => {
  const envExample = read(".env.example");

  it("the Dockerfile leads with the safe publish form and names the unsafe one", () => {
    expect(dockerfile).toContain("-p 127.0.0.1:8787:8787"); // the form that is safe
    expect(dockerfile).toMatch(/UNSAFE\s+docker run -p 8787:8787/); // …labelled against the one that is not
  });

  it("the Dockerfile explains WHY this image in particular", () => {
    expect(dockerfile).toContain("NO per-request authentication");
    expect(dockerfile).toMatch(/Host: localhost/); // the header that defeats the allowlist
    expect(dockerfile).toContain("0.0.0.0"); // what the addressless form actually means
  });

  it(".env.example carries the same guidance, in the section about binding", () => {
    expect(envExample).toMatch(/SAFE\s+docker run -p 127\.0\.0\.1:8787:8787/);
    expect(envExample).toMatch(/UNSAFE\s+docker run -p 8787:8787/);
    expect(envExample).toContain("NO per-request authentication");
    // …and the supported alternative, so the reader is not left with only a prohibition.
    expect(envExample).toMatch(/tailscale serve|SSH tunnel|reverse proxy/);
  });

  it("no file hands the reader a recipe for opening the port", () => {
    // docker-compose.yml used to say: "to expose deliberately, drop the 127.0.0.1: prefix AND set
    // REST_ALLOWED_HOSTS" — a step-by-step for the exact exposure, phrased as a supported option,
    // with a second setting alongside it that reads like a safety measure and is not one
    // (REST_ALLOWED_HOSTS widens which Host values are ACCEPTED; it adds no identity check).
    // Assert the RECIPE is gone rather than the words: compose still says "DO NOT DROP THE
    // 127.0.0.1: PREFIX", which contains the same words and is the opposite instruction.
    const compose = read("docker-compose.yml");
    for (const text of [dockerfile, compose, envExample]) {
      expect(text).not.toMatch(/to expose (it )?deliberately/i);
      expect(text).not.toMatch(/drop the ["'`]?127\.0\.0\.1[:"'`]* ?prefix AND set/i);
    }
    // …and the prohibition that replaced it is really there (guard: the two assertions above are
    // satisfied by a file that says nothing at all about the prefix).
    expect(compose).toMatch(/DO NOT DROP THE "127\.0\.0\.1:" PREFIX/);
  });
});

describe("package identity and license", () => {
  it("the gateway package is Postern, Apache-2.0, node>=22 — and publishable", () => {
    expect(pkg.name).toBe("postern");
    // The tree relicensed AGPL-3.0-or-later -> Apache-2.0: an AGPL SDK cannot be linked by a
    // commercial connector or agent author without opening their source, which forecloses the
    // third-party ecosystem the platform is. This assertion, the Dockerfile label and LICENSE
    // must agree; the three drifting apart is how a repo ends up claiming two licences at once.
    expect(pkg.license).toBe("Apache-2.0");
    expect((pkg.engines as Record<string, string>).node).toBe(">=22");
    // Exactly this string: npm's provenance and trusted publishing compare it with the repository the
    // release workflow runs in, and refuse the publish when they differ.
    expect((pkg.repository as Record<string, string>).url).toBe(
      "git+https://github.com/getpostern/postern.git",
    );
    // This claim changed with install-with-one-command (design note, section 4). The package used to be
    // `private: true`, which kept an accidental `npm publish` from shipping a package whose files nobody
    // had designed. Now the files are designed (below, and the packed tarball is checked by
    // src/packaging.pack.test.ts), and publishing is the release workflow's job alone.
    expect("private" in pkg).toBe(false);
    expect(pkg.bin).toEqual({ postern: "dist/cli/main.js" });
    // No `os`/`cpu` field: on Windows the install must succeed so that Postern's own message can say
    // what works, instead of npm's EBADPLATFORM.
    expect("os" in pkg).toBe(false);
    expect("cpu" in pkg).toBe(false);
  });

  it("`files` is exactly the shipped set, and every dependency is bundled", () => {
    // Test helpers are compiled into dist/ by the build config and are taken out here.
    expect(pkg.files).toEqual([
      "dist/",
      "!dist/test-support/",
      "apps/web/dist/",
      "db/migrations/",
      "THIRD-PARTY-NOTICES.md",
      "NOTICE",
      "SECURITY.md",
    ]);
    // ADR 0048, point 8: the package carries the full tested tree. It is bundled, because npm 12 reads
    // no npm-shrinkwrap.json (scripts/release-proof/pack-hooks.mjs). `true` bundles every dependency,
    // so a dependency added later cannot be left out of the bundle by a list that was not updated.
    expect(pkg.bundleDependencies).toBe(true);
    // The lockfile says which packages that is; the packed tarball is checked against it.
    const lock = JSON.parse(read("package-lock.json")) as {
      packages: Record<string, { inBundle?: boolean; dev?: boolean }>;
    };
    const inBundle = Object.entries(lock.packages).filter(([, e]) => e.inBundle);
    expect(inBundle.length).toBeGreaterThan(Object.keys(pkg.dependencies as object).length); // guard
    for (const dep of Object.keys(pkg.dependencies as object)) {
      expect(lock.packages[`node_modules/${dep}`]?.inBundle).toBe(true);
    }
    expect(inBundle.filter(([k, e]) => e.dev || k.includes("@embedded-postgres/"))).toEqual([]);
  });

  it("the npm package's database programs are four exact pins of one version, on the image's Postgres major", () => {
    const opt = pkg.optionalDependencies as Record<string, string>;
    expect(Object.keys(opt).sort()).toEqual([
      "@embedded-postgres/darwin-arm64",
      "@embedded-postgres/darwin-x64",
      "@embedded-postgres/linux-arm64",
      "@embedded-postgres/linux-x64",
    ]);
    const versions = new Set(Object.values(opt));
    expect(versions.size).toBe(1);
    const [version] = [...versions];
    // Every published version carries a `-beta.N` label, so a range such as `^16.16.0-beta.19` would
    // also take a later beta of the same version without a word (evidence page, trap 8). Exact only.
    expect(version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    // ADR 0048: the same Postgres major as the image, so one schema and one suite cover both ways.
    const compose = read("docker-compose.yml");
    const imageMajor = /^\s*image:\s*postgres:(\d+)\s*$/m.exec(compose)?.[1];
    expect(imageMajor).toBeDefined(); // guard: the compose file's database image was found
    expect(version.split(".")[0]).toBe(imageMajor);
    // …and the lockfile holds the same exact versions (a hand edit of package.json alone is caught).
    const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { version?: string }> };
    for (const name of Object.keys(opt)) expect(lock.packages[`node_modules/${name}`]?.version).toBe(version);
  });

  it("the version lives in package.json; the lockfile agrees, and nothing runs at install", () => {
    // The release workflow refuses a tag that is not `v` + this version before anything is published.
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    const lock = JSON.parse(read("package-lock.json")) as {
      version: string;
      packages: Record<string, { version?: string }>;
    };
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages[""].version).toBe(pkg.version);
    // Acceptance 16: it works when no install script runs, so it must not need one of its own.
    const scripts = pkg.scripts as Record<string, string>;
    for (const s of ["preinstall", "install", "postinstall"]) expect(scripts[s]).toBeUndefined();
    // A pack in the checkout is refused: it would bundle the checkout's node_modules, where build tools
    // and install scripts run. The one way to pack is scripts/release-proof/pack.mjs, which installs the
    // bundle in a folder of its own (src/packaging.pack.test.ts proves what it makes).
    expect(scripts.prepack).toBe("node scripts/release-proof/pack.mjs --refuse");
    expect(scripts["pack:release"]).toBe("node scripts/release-proof/pack.mjs");
  });

  it("the image does not carry the npm package's database programs", () => {
    // The image keeps its own Postgres (the compose file's). Its runner installs production
    // dependencies without the optional ones, so the Linux platform package (about 58 MB) stays out.
    const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
    expect(runner.length).toBeGreaterThan(100); // guard: the runner stage was found
    expect(runner).toMatch(/^RUN npm ci --omit=dev --omit=optional\s*$/m);
  });

  it("the Console package matches it", () => {
    expect(consolePkg.name).toBe("@postern/console");
    expect(consolePkg.license).toBe("Apache-2.0");
    expect(consolePkg.private).toBe(true);
  });

  it("LICENSE is the Apache-2.0 text itself, not just a claim about it", () => {
    // The metadata assertions above prove the three CLAIMS agree with each other — they never
    // read the LICENSE body, so Apache metadata over an AGPL LICENSE passed green. That gap is
    // the exact drift this block exists to refuse, so the text is read, not trusted.
    const license = read("LICENSE");
    expect(license).toContain("Apache License");
    expect(license).toContain("Version 2.0, January 2004");
    expect(license).not.toMatch(/GNU AFFERO|AGPL/);
  });

  it("the wire/env/DB identifiers keep their historical pci prefix", () => {
    // Deliberately NOT renamed with the package (spec §6): PCI_* env names, the `pci` DB role and the
    // X-PCI-Webhook-Secret header are live-deployment contracts, and renaming them breaks every
    // existing install for cosmetics. This asserts the decision so a future "finish the rename" pass
    // has to argue with a test instead of quietly breaking upgrades.
    const compose = read("docker-compose.yml");
    expect(compose).toContain("PCI_MASTER_KEY");
    expect(compose).toContain("POSTGRES_USER:-pci");
  });
});

describe("the Console directory is found relative to the MODULE, never the cwd", () => {
  const cwd = process.cwd();
  afterEach(() => {
    process.chdir(cwd);
    delete process.env.PCI_CONSOLE_DIR;
  });

  it("resolves to the same absolute path from any working directory", () => {
    // THE BUG: it was the cwd-relative literal "apps/web/dist", so `node dist/index.js` started from
    // anywhere but the image/repo root served a JSON 404 for every browser request with nothing in
    // the logs explaining it. Two calls from two different cwds is the only assertion that can tell
    // a module-relative resolution apart from a cwd-relative one.
    const fromRepo = defaultStaticDir();
    process.chdir(tmpdir());
    const fromElsewhere = defaultStaticDir();
    expect(path.isAbsolute(fromRepo)).toBe(true);
    expect(fromElsewhere).toBe(fromRepo);
    expect(fromRepo.endsWith(path.join("apps", "web", "dist"))).toBe(true);
  });

  it("PCI_CONSOLE_DIR overrides it, and an EMPTY value is read as unset", () => {
    const builtin = defaultStaticDir();
    process.env.PCI_CONSOLE_DIR = path.join(tmpdir(), "somewhere-else");
    expect(defaultStaticDir()).toBe(path.join(tmpdir(), "somewhere-else"));
    // Empty must mean unset: docker-compose's `${VAR:-}` idiom delivers "" for every unset knob, so a
    // naive truthiness-free read would point the Console at the process cwd for every Docker user.
    process.env.PCI_CONSOLE_DIR = "";
    expect(defaultStaticDir()).toBe(builtin);
  });
});

// The "say it once" flag is module-level, so these cases share it. That is safe WITHOUT relying on
// which other suites exist: vitest gives every test FILE its own module registry (isolate defaults to
// true), so the flag starts unset here no matter how many other suites import createRestApp — and
// several do (rest/healthz, rest/app, rest/ingest, rest/exposure-routes, plus src/bootstrap.ts at
// boot). Order still matters WITHIN this block: the no-repeat case has to follow the case that fires.
describe("a missing Console announces itself exactly once, on a real miss", () => {
  const lines = (spy: MockInstance): string[] =>
    spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("Console assets not found"));

  /** Mount the app on a real socket, make one request, tear it down. Returns the status. */
  async function requestOnce(deps: RestDeps, pathname: string): Promise<number> {
    const server = createServer(createRestApp(deps));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      return (await fetch(`http://127.0.0.1:${port}${pathname}`)).status;
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  }

  it("stays silent when the directory exists — a missing FILE is an ordinary 404", async () => {
    // tmpdir() exists but holds no index.html, so this is a genuine static miss against a present
    // build directory. Commenting on that would make the line fire on every 404 a real deploy serves.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await requestOnce({ staticDir: tmpdir() }, "/some-page")).toBe(404);
    expect(lines(spy)).toEqual([]);
    spy.mockRestore();
  });

  it("stays silent for an /api miss — that is never a Console request", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = path.join(tmpdir(), "postern-no-console-here");
    expect(await requestOnce({ staticDir: missing }, "/api/nope")).toBe(404);
    expect(lines(spy)).toEqual([]);
    spy.mockRestore();
  });

  it("names the path, the failing request, and both fixes when the build is absent", async () => {
    // Without this line the failure is completely silent: /healthz green, the API answering, and the
    // browser getting {"error":"not found"} with nothing anywhere connecting it to a missing build.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = path.join(tmpdir(), "postern-no-console-here");
    expect(await requestOnce({ staticDir: missing }, "/sources")).toBe(404);
    expect(lines(spy)).toHaveLength(1);
    expect(lines(spy)[0]).toContain(missing); // the directory we ACTUALLY looked in
    expect(lines(spy)[0]).toContain("/sources"); // the request that failed
    expect(lines(spy)[0]).toContain("PCI_CONSOLE_DIR"); // the knob that fixes it
    expect(lines(spy)[0]).toContain("npm run build --prefix apps/web"); // the other way to fix it
    spy.mockRestore();
  });

  it("does not repeat itself on the next request", async () => {
    // A browser retrying, or a health-checking proxy, must not turn one diagnostic into a log flood.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const missing = path.join(tmpdir(), "postern-still-no-console");
    expect(await requestOnce({ staticDir: missing }, "/audit")).toBe(404);
    expect(lines(spy)).toEqual([]);
    spy.mockRestore();
  });
});

describe("third-party licence obligations", () => {
  const FONT_LICENSES = [
    "apps/web/public/fonts/OFL-Cormorant-Garamond.txt",
    "apps/web/public/fonts/OFL-EB-Garamond.txt",
    "apps/web/public/fonts/OFL-Courier-Prime.txt",
  ];

  it("every vendored font family ships the VERBATIM OFL 1.1 text, not a summary", () => {
    for (const rel of FONT_LICENSES) {
      const text = read(rel);
      // Length + the licence's own structural headings: a one-line "licensed under OFL 1.1" note or a
      // paraphrase satisfies neither. These strings are from the licence body itself.
      expect(text.length).toBeGreaterThan(3000);
      expect(text).toContain("SIL OPEN FONT LICENSE Version 1.1");
      expect(text).toContain("PERMISSION & CONDITIONS");
      expect(text).toContain("Reserved Font Name");
      expect(text).toContain("TERMINATION");
      expect(text).toMatch(/^Copyright \d{4}/m); // the per-family copyright line
    }
  });

  it("each of the six woff2 binaries is covered by one of those three texts", () => {
    // Guard against a seventh cut being vendored with no licence: the family list here is derived from
    // the file names on disk, so adding `some-new-family-400.woff2` fails until its OFL ships too.
    const dir = new URL("../apps/web/public/fonts/", import.meta.url);
    const files = readFileSync(new URL("README.md", dir), "utf8");
    const covered = ["cormorant-garamond", "eb-garamond", "courier-prime"];
    const cuts = [...files.matchAll(/`([a-z0-9-]+)\.woff2`/g)].map((m) => m[1]);
    expect(cuts.length).toBe(6); // guard: the README table was actually parsed
    for (const cut of cuts) {
      expect(covered.some((fam) => cut.startsWith(fam))).toBe(true);
    }
  });

  it("THIRD-PARTY-NOTICES.md names the two dependencies that carry real obligations", () => {
    expect(notices).toContain("ical.js");
    expect(notices).toContain("MPL-2.0");
    expect(notices).toContain("caniuse-lite");
    expect(notices).toContain("CC-BY-4.0");
    // …and points at the font texts, so the fonts are discoverable from the repository root.
    for (const rel of FONT_LICENSES) expect(notices).toContain(rel);
  });
});

// The release workflow is the only thing that publishes, and the shape of its jobs is the control: a
// proof that failed, was cancelled or was skipped must keep BOTH publishes from running (plan, acceptance
// 23). The workflows are READ AS YAML here and the jobs and steps checked as data, because text matching
// was satisfied by comments and blind to `continue-on-error` (a job that fails with it reports success
// to the jobs that need it). No YAML package: parseYaml below reads the subset these files use and
// throws on anything else (anchors, aliases, tags, flow mappings), so a construct it does not know can
// never be misread as passing.

type Y = string | null | Y[] | { [key: string]: Y };
type Job = Record<string, any>;
type Step = Record<string, any>;

/** A YAML reader for the subset of the repository's workflows. Every scalar is a string; `key:` is null. */
function parseYaml(text: string): Y {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  const indentOf = (l: string) => /^ */.exec(l)![0].length;
  const skip = () => {
    while (i < lines.length && (lines[i].trim() === "" || /^\s*#/.test(lines[i]))) i++;
  };
  const stripComment = (v: string) => {
    let q: string | null = null;
    for (let k = 0; k < v.length; k++) {
      const c = v[k];
      if (q) {
        if (c === q) q = null;
      } else if (c === '"' || c === "'") {
        if (k === 0 || /\s/.test(v[k - 1])) q = c;
      } else if (c === "#" && (k === 0 || /\s/.test(v[k - 1]))) return v.slice(0, k).trimEnd();
    }
    return v.trimEnd();
  };
  const scalar = (raw: string): Y => {
    const v = stripComment(raw).trim();
    if (v === "") return null;
    if (/^[&*!]/.test(v) || (v.startsWith("{") && v !== "{}")) throw new Error(`unsupported YAML: ${v}`);
    if (v === "{}") return {};
    if (v.startsWith("[")) {
      if (!v.endsWith("]")) throw new Error(`unsupported flow sequence: ${v}`);
      const inner = v.slice(1, -1).trim();
      return inner === "" ? [] : inner.split(",").map((p) => scalar(p) as string);
    }
    if (v.startsWith('"')) {
      if (!v.endsWith('"') || v.length < 2) throw new Error(`unterminated string: ${v}`);
      return JSON.parse(v) as string;
    }
    if (v.startsWith("'")) {
      if (!v.endsWith("'") || v.length < 2) throw new Error(`unterminated string: ${v}`);
      return v.slice(1, -1).replace(/''/g, "'");
    }
    return v;
  };
  const blockScalar = (style: string, parentIndent: number): string => {
    const body: string[] = [];
    while (i < lines.length && (lines[i].trim() === "" || indentOf(lines[i]) > parentIndent))
      body.push(lines[i++]);
    while (body.length && body[body.length - 1].trim() === "") body.pop();
    const first = body.find((l) => l.trim() !== "");
    const cut = first ? indentOf(first) : 0;
    const dedented = body.map((l) => l.slice(Math.min(cut, indentOf(l))));
    const out = style.startsWith(">") ? dedented.join(" ").replace(/ {2,}/g, " ") : dedented.join("\n");
    return style.endsWith("-") ? out : out + "\n";
  };
  const KEY = /^([A-Za-z0-9_.-][A-Za-z0-9_./-]*):(?:\s+(.*))?$/;
  const value = (rest: string | undefined, indent: number): Y => {
    const r = (rest ?? "").trim();
    if (/^[|>][-+]?$/.test(stripComment(r))) return blockScalar(stripComment(r), indent);
    if (stripComment(r) !== "") return scalar(r);
    skip();
    if (i >= lines.length) return null;
    const next = indentOf(lines[i]);
    if (next > indent) return block(next);
    if (next === indent && lines[i].trimStart().startsWith("- ")) return sequence(indent);
    return null;
  };
  const mapping = (indent: number): { [key: string]: Y } => {
    const out: { [key: string]: Y } = {};
    for (
      skip();
      i < lines.length && indentOf(lines[i]) === indent && !lines[i].trimStart().startsWith("-");
      skip()
    ) {
      const m = KEY.exec(lines[i].trim());
      if (!m) throw new Error(`line ${i + 1}: not a key: ${lines[i]}`);
      if (m[1] in out) throw new Error(`line ${i + 1}: duplicate key ${m[1]}`);
      i++;
      out[m[1]] = value(m[2], indent);
    }
    return out;
  };
  const sequence = (indent: number): Y[] => {
    const out: Y[] = [];
    for (
      skip();
      i < lines.length && indentOf(lines[i]) === indent && lines[i].trimStart().startsWith("-");
      skip()
    ) {
      const content = lines[i].trimStart().replace(/^-\s?/, "");
      if (content.trim() === "") {
        i++;
        out.push(value("", indent));
      } else if (KEY.test(stripComment(content).trim())) {
        lines[i] = " ".repeat(indent + 2) + content; // the item is a mapping that starts on this line
        out.push(mapping(indent + 2));
      } else {
        i++;
        out.push(scalar(content));
      }
    }
    return out;
  };
  const block = (indent: number): Y =>
    lines[i].trimStart().startsWith("- ") ? sequence(indent) : mapping(indent);
  skip();
  const doc = block(indentOf(lines[i]));
  skip();
  if (i < lines.length) throw new Error(`line ${i + 1}: not read: ${lines[i]}`);
  return doc;
}

/** A step's script with its shell comment lines taken out (a comment can never satisfy a check). */
const scriptOf = (step: Step | undefined): string =>
  String(step?.run ?? "")
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

/** The lines of the `if … then` whose line is `cond`, up to its own `fi` (nested ones counted). */
function ifBlock(script: string, cond: string): string[] {
  const lines = script.split("\n").map((l) => l.trim());
  const at = lines.indexOf(cond);
  expect(at, `no line ${cond}`).toBeGreaterThanOrEqual(0);
  const out: string[] = [];
  let depth = 1;
  for (const l of lines.slice(at + 1)) {
    if (/^if\b/.test(l)) depth++;
    if (l === "fi") depth--;
    if (depth === 0) return out;
    if (depth === 1) out.push(l);
  }
  throw new Error(`no fi after ${cond}`);
}
/** The lines of a `case` branch, up to its `;;`. */
function caseBranch(script: string, label: string): string[] {
  const lines = script.split("\n").map((l) => l.trim());
  const at = lines.indexOf(label);
  expect(at, `no branch ${label}`).toBeGreaterThanOrEqual(0);
  const end = lines.indexOf(";;", at);
  return lines.slice(at + 1, end);
}

const workflowDir = new URL("../.github/workflows/", import.meta.url);
const workflowFiles = readdirSync(workflowDir).filter((f) => f.endsWith(".yml"));
const workflows = new Map(
  workflowFiles.map((f) => [f, parseYaml(readFileSync(new URL(f, workflowDir), "utf8")) as Job]),
);
const release = workflows.get("release.yml")!;
const jobs = release.jobs as Record<string, Job>;
const stepsOf = (job: string): Step[] => (jobs[job]?.steps ?? []) as Step[];
const step = (job: string, name: string): Step => {
  const s = stepsOf(job).find((x) => x.name === name);
  expect(s, `${job} has no step "${name}"`).toBeDefined();
  return s!;
};
const allSteps = (wf: Job): [string, Step][] =>
  Object.entries(wf.jobs as Record<string, Job>).flatMap(([j, job]) =>
    ((job.steps ?? []) as Step[]).map((s) => [j, s] as [string, Step]),
  );
const PUBLISH = ["publish-npm"];

type V = string | number | boolean | null | { [key: string]: V };
const truthy = (v: V) => !(v === false || v === 0 || v === "" || v === null || Number.isNaN(v));

/**
 * GitHub's expression language, the part a condition of the release may use: contexts, literals, `!`,
 * `==`, `!=`, `&&`, `||` and parentheses, with the rules of docs.github.com "Expressions": operands of
 * two types are compared as numbers (null 0, false 0, true 1, '' 0, any other non-number string NaN),
 * strings ignoring case; `&&` and `||` give one of their operands; false, 0, '', null and NaN are falsy.
 * A missing property is an empty string ("Contexts"). It REFUSES a function call, so no condition read
 * by it can hold a status function (always(), success(), failure(), cancelled()) and look past a need.
 */
function evalExpr(src: string, ctx: Record<string, V>): V {
  const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(src);
  const body = wrapped ? wrapped[1] : src;
  // `if: ${{ a }} && b` is a non-empty string, which GitHub reads as true: never let one through.
  if (/\$\{\{|\}\}/.test(body)) throw new Error(`text outside the expression: ${src}`);
  const toks = (body.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[!()]|[A-Za-z_][\w.-]*|-?\d+(?:\.\d+)?|\S/g) ??
    []) as string[];
  let k = 0;
  const num = (v: V): number =>
    v === null || v === false || v === ""
      ? 0
      : v === true
        ? 1
        : typeof v === "number"
          ? v
          : typeof v === "string" && /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(v)
            ? Number(v)
            : NaN;
  const eq = (a: V, b: V): boolean =>
    typeof a === "string" && typeof b === "string"
      ? a.toLowerCase() === b.toLowerCase()
      : typeof a === typeof b && (a === null) === (b === null)
        ? a === b
        : num(a) === num(b);
  const primary = (): V => {
    const t = toks[k++];
    if (t === undefined) throw new Error(`expression ends early: ${src}`);
    if (t === "(") {
      const v = or();
      if (toks[k++] !== ")") throw new Error(`no ) in ${src}`);
      return v;
    }
    if (t.startsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    if (/^-?\d/.test(t)) return Number(t);
    if (t === "true" || t === "false") return t === "true";
    if (t === "null") return null;
    if (!/^[A-Za-z_]/.test(t)) throw new Error(`unexpected ${t} in ${src}`);
    if (toks[k] === "(") throw new Error(`a function call (${t}) in ${src}`);
    let v: V = ctx;
    for (const part of t.split(".")) {
      v = v !== null && typeof v === "object" && part in v ? v[part] : "";
    }
    return v;
  };
  const unary = (): V => (toks[k] === "!" ? (k++, !truthy(unary())) : primary());
  const cmp = (): V => {
    const a = unary();
    if (toks[k] !== "==" && toks[k] !== "!=") return a;
    const op = toks[k++];
    const same = eq(a, unary());
    return op === "==" ? same : !same;
  };
  const and = (): V => {
    let a = cmp();
    while (toks[k] === "&&") {
      k++;
      const b = cmp();
      a = truthy(a) ? b : a;
    }
    return a;
  };
  const or = (): V => {
    let a = and();
    while (toks[k] === "||") {
      k++;
      const b = and();
      a = truthy(a) ? a : b;
    }
    return a;
  };
  const v = or();
  if (k !== toks.length) throw new Error(`not read: ${toks.slice(k).join(" ")} in ${src}`);
  return v;
}

/** How a value reaches an `env:` entry: an expression's value as text, null as nothing. */
const render = (value: unknown, ctx: Record<string, V>): string => {
  const s = String(value ?? "");
  if (!/^\s*\$\{\{[\s\S]*\}\}\s*$/.test(s)) return s;
  const v = evalExpr(s, ctx);
  return v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
};

/**
 * Every way the release workflow can start. A push has no inputs (GitHub fills them only for a manual
 * run), so a default can never turn a pushed tag into a rehearsal; a manual run without `-f` gets the
 * defaults this file declares.
 */
type Start = {
  name: string;
  event: "push" | "workflow_dispatch";
  ref: string;
  set?: Record<string, boolean>;
};
const STARTS: Start[] = [
  { name: "a pushed tag", event: "push", ref: "refs/tags/v0.3.0" },
  { name: "a manual run on a tag, without the input", event: "workflow_dispatch", ref: "refs/tags/v0.3.0" },
  {
    name: "a manual run on a tag, rehearsal=false",
    event: "workflow_dispatch",
    ref: "refs/tags/v0.3.0",
    set: { rehearsal: false },
  },
  {
    name: "a rehearsal on a branch",
    event: "workflow_dispatch",
    ref: "refs/heads/main",
    set: { rehearsal: true },
  },
  {
    name: "a rehearsal on a tag",
    event: "workflow_dispatch",
    ref: "refs/tags/v0.3.0",
    set: { rehearsal: true },
  },
];
function startCtx(s: Start): Record<string, V> {
  const declared = ((release.on as Job).workflow_dispatch?.inputs ?? {}) as Record<string, Job>;
  const inputs: Record<string, V> = {};
  if (s.event === "workflow_dispatch") {
    for (const [name, d] of Object.entries(declared)) {
      if (d.type !== "boolean") throw new Error(`input ${name} is not a boolean`);
      if (d.default !== "true" && d.default !== "false")
        throw new Error(`input ${name}: default ${d.default}`);
      inputs[name] = d.default === "true";
    }
    for (const [name, v] of Object.entries(s.set ?? {})) {
      if (!(name in declared)) throw new Error(`GitHub refuses an undeclared input ${name}`);
      inputs[name] = v;
    }
  }
  const asText = Object.fromEntries(Object.entries(inputs).map(([n, v]) => [n, String(v)]));
  return {
    github: { event_name: s.event, ref: s.ref, event: s.event === "push" ? {} : { inputs: asText } },
    inputs,
  };
}
const isRehearsal = (s: Start) => s.set?.rehearsal === true;

/** A step's script, run the way a runner runs one (`bash -e`), with the env GitHub would give it. */
function runStep(job: string, s: Step, start: Start, extra: Record<string, string>, cwd: string) {
  const ctx = startCtx(start);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...(jobs[job].env ?? {}), ...(s.env ?? {}) }))
    if (!(k in extra)) env[k] = render(v, ctx);
  const file = path.join(cwd, ".step.sh");
  const out = path.join(cwd, ".github_output");
  writeFileSync(file, String(s.run));
  writeFileSync(out, "");
  const r = spawnSync("bash", ["--noprofile", "--norc", "-e", file], {
    cwd,
    encoding: "utf8",
    timeout: 20_000, // a step that never ends is killed, and its null exit code fails the test
    env: {
      PATH: process.env.PATH,
      GITHUB_EVENT_NAME: start.event,
      GITHUB_REF: start.ref,
      GITHUB_OUTPUT: out,
      ...env,
      ...extra,
    },
  });
  return { code: r.status, log: `${r.stdout}${r.stderr}`, output: readFileSync(out, "utf8") };
}

describe("the workflow reader", () => {
  it("reads the forms the workflows use, and refuses what it does not know", () => {
    const doc = parseYaml(
      'a: [x, "y z"]\nb:\n  - c: 1 # note\n    d: |\n      line one\n      # kept\n  - e\nf: >-\n  one\n  two\ng:\n',
    );
    expect(doc).toEqual({
      a: ["x", "y z"],
      b: [{ c: "1", d: "line one\n# kept\n" }, "e"],
      f: "one two",
      g: null,
    });
    expect(() => parseYaml("a: &x 1\n")).toThrow();
    expect(() => parseYaml("a: { b: 1 }\n")).toThrow();
    expect(() => parseYaml("a: 1\na: 2\n")).toThrow();
    expect(Object.keys(jobs).length).toBeGreaterThan(10); // guard: the release workflow was read
  });

  it("evaluates an expression the way GitHub does, and refuses a function call and text outside it", () => {
    const ctx: Record<string, V> = { github: { event_name: "push" }, inputs: { on: true, off: false } };
    const cases: [string, V][] = [
      ["'' == false", true], // two types: both numbers, 0 == 0
      ["inputs.missing == false", true], // a missing property is ''
      ["inputs.missing", ""],
      ["!inputs.missing", true],
      ["'PUSH' == github.event_name", true], // strings ignore case
      ["'1' == 1", true],
      ["'yes' == true", false], // NaN equals nothing
      ["inputs.on == 'true'", false], // true is 1, 'true' is NaN
      ["inputs.off || 'x'", "x"],
      ["inputs.on && 'y'", "y"],
      ["!inputs.on == false", true], // ! binds tighter than ==
      ["${{ github.event_name != 'push' }}", false],
      ["(inputs.off || inputs.on) && !(inputs.off)", true],
    ];
    for (const [e, want] of cases) expect(evalExpr(e, ctx), e).toBe(want);
    for (const bad of ["always()", "success() && true", "!cancelled()", "${{ true }} && false", "a ==", "(a"])
      expect(() => evalExpr(bad, ctx), bad).toThrow();
  });
});

describe("the release workflow publishes the npm package, and only after every proof", () => {
  it("replaces release-image.yml, runs on a version tag or by hand, never on a pull request, and reads only", () => {
    expect(existsSync(new URL("../.github/workflows/release-image.yml", import.meta.url))).toBe(false);
    const { push, workflow_dispatch: dispatch, ...other } = release.on as Job;
    expect(other).toEqual({});
    expect(push).toEqual({ tags: ["v*"] });
    // One input, a boolean that is false unless it is set: a manual run without it is a real release run.
    expect(Object.keys(dispatch.inputs)).toEqual(["rehearsal"]);
    const { description, ...input } = dispatch.inputs.rehearsal as Job;
    expect(description).toMatch(/rehearsal/i);
    expect(input).toEqual({ type: "boolean", default: "false" });
    expect(release.permissions).toEqual({ contents: "read" });
  });

  it("the publish job needs every other job, runs in `release`, and cannot look past a need", () => {
    const others = Object.keys(jobs)
      .filter((j) => !PUBLISH.includes(j))
      .sort();
    expect(others).toEqual(
      expect.arrayContaining([
        "version",
        "pack",
        "check-package",
        "proof",
        "proof-scripts-off",
        "proof-root",
      ]),
    );
    expect(others).toEqual(
      expect.arrayContaining(["backup-for-move", "restore-moved", "move-from-container", "db-bundled"]),
    );
    for (const p of PUBLISH) {
      const job = jobs[p];
      expect([...(job.needs as string[])].sort(), p).toEqual(others);
      expect(job.environment, p).toBe("release");
      // Its `if:` (the rehearsal) holds no status function, so GitHub's implicit `success()` stands and a
      // need that did not succeed still skips it: the reader refuses a call such as always() or success().
      expect(() => evalExpr(String(job.if), startCtx(STARTS[0])), `${p}: ${job.if}`).not.toThrow();
      // …and the first thing each one does is to refuse when a need did not succeed.
      const check = scriptOf(job.steps[0]);
      expect(job.steps[0].env.NEEDS).toBe("${{ toJSON(needs) }}");
      expect(check).toContain('const bad = Object.entries(needs).filter(([, n]) => n.result !== "success");');
      expect(check).toContain(`if (Object.keys(needs).length < ${others.length} || bad.length) {`);
      expect(check).toContain("process.exit(1);");
    }
  });

  it("no job and no step may fail and still count as passed", () => {
    for (const [file, wf] of workflows) {
      for (const [name, job] of Object.entries(wf.jobs as Record<string, Job>)) {
        expect("continue-on-error" in job, `${file} ${name}`).toBe(false);
      }
      for (const [name, s] of allSteps(wf)) {
        expect("continue-on-error" in s, `${file} ${name}: ${s.name}`).toBe(false);
        // A step runs only when the ones before it passed; the one exception keeps a failed proof's logs.
        if ("if" in s)
          expect(
            [s.if, s.uses?.startsWith("actions/upload-artifact@")],
            `${file} ${name}: ${s.name}`,
          ).toEqual(["failure()", true]);
      }
    }
    // Outside the publish job's reads of the registry, no script swallows a failure.
    for (const [name, s] of allSteps(release)) {
      if (name === "publish-npm") continue;
      expect(scriptOf(s), `${name}: ${s.name}`).not.toMatch(/\|\|\s*(true|:)(\s|;|$)|set \+e|\|\|\s*exit 0/);
    }
  });

  it("refuses a run that is not on a tag, a version that is not plain, a tag that is not it, and a commit off main", () => {
    const steps = stepsOf("version");
    expect(steps[0].name).toBe("Refuse a run with no version tag to publish");
    expect(scriptOf(steps[0])).toContain("refs/tags/v*)");
    expect(caseBranch(scriptOf(steps[0]), "*)")).toContain("exit 1");
    const v = scriptOf(step("version", "The package version must equal the tag, and be a plain version"));
    expect(v).toContain(
      "plain='^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$'",
    );
    expect(ifBlock(v, 'if ! [[ "$pkg" =~ $plain ]]; then')).toContain("exit 1");
    expect(ifBlock(v, 'if [ "$pkg" != "$tag" ]; then')).toContain("exit 1");
    expect(ifBlock(v, 'if [ "$lock" != "$pkg" ] || [ "$lockroot" != "$pkg" ]; then')).toContain("exit 1");
    const onMain = step("version", "The tag's commit is on the default branch");
    expect(onMain.env.DEFAULT_BRANCH).toBe("${{ github.event.repository.default_branch }}");
    expect(
      ifBlock(
        scriptOf(onMain),
        'if ! git merge-base --is-ancestor "$GITHUB_SHA" "origin/${DEFAULT_BRANCH}"; then',
      ),
    ).toContain("exit 1");
    expect(step("version", "Checkout").with["fetch-depth"]).toBe("0");
  });

  it("packs once, checks the tarball and scrubs it on a runner where nothing was built", () => {
    expect(scriptOf(step("pack", "Pack once"))).toContain(
      'node scripts/release-proof/pack.mjs --out "$RUNNER_TEMP/pack"',
    );
    expect(jobs["check-package"].needs).toBe("pack");
    expect(stepsOf("check-package").some((s) => /npm (ci|install)|npm run build/.test(scriptOf(s)))).toBe(
      false,
    );
    expect(scriptOf(step("check-package", "Check what the tarball holds"))).toBe(
      'node scripts/release-proof/check-tarball.mjs "$RUNNER_TEMP/package/${FILE}" --repo .',
    );
    const scrub = scriptOf(step("check-package", "Scrub check on the unpacked files")).trim().split("\n");
    expect(scrub[scrub.length - 1]).toBe('bash .github/scripts/scrub-shapes.sh "$u/package"');
    expect(scrub.join("\n")).toContain("gunzip -c");
  });

  it("proves the packed file on four systems and three Node lines, scripts off with npm 12, and as root", () => {
    expect(jobs.proof.strategy.matrix).toEqual({
      os: ["ubuntu-24.04", "ubuntu-24.04-arm", "macos-15", "macos-15-intel"],
      node: ["22", "24", "26"],
    });
    expect(jobs.proof.strategy["fail-fast"]).toBe("false");
    expect(scriptOf(step("proof", "The life of a folder install"))).toBe(
      'node scripts/release-proof/prove.mjs lifecycle --label folder --tgz "$RUNNER_TEMP/package/${FILE}" --work "$RUNNER_TEMP/pf" --rest-port 28787 --mcp-port 28788',
    );
    expect(scriptOf(step("proof", "The life of a global install whose files are read-only"))).toBe(
      'node scripts/release-proof/prove.mjs lifecycle --label global --global --read-only --tgz "$RUNNER_TEMP/package/${FILE}" --work "$RUNNER_TEMP/pg" --rest-port 28787 --mcp-port 28788',
    );
    expect(jobs["proof-scripts-off"].strategy.matrix.include).toEqual([
      { os: "ubuntu-24.04", how: "--npm 12.2.3" },
      { os: "ubuntu-24.04-arm", how: "--npm 12.2.3" },
      { os: "macos-15", how: "--ignore-scripts" },
      { os: "macos-15-intel", how: "--ignore-scripts" },
    ]);
    const off = scriptOf(step("proof-scripts-off", "The life of an install that ran no install script"));
    expect(off).toContain('read -ra how <<< "$HOW"');
    expect(off).toContain('node scripts/release-proof/prove.mjs lifecycle --label scripts-off "${how[@]}"');
    expect(scriptOf(step("proof-root", "A start as root is refused before anything is created"))).toBe(
      'sudo env "PATH=$PATH" node scripts/release-proof/prove.mjs root-refusal --tgz "$RUNNER_TEMP/package/${FILE}" --work "$RUNNER_TEMP/pr"',
    );
    expect(scriptOf(step("backup-for-move", "Make an install with invented data, and back it up"))).toMatch(
      /^node scripts\/release-proof\/prove\.mjs seed-backup /,
    );
    expect(scriptOf(step("restore-moved", "Restore it here, and read every fact back"))).toMatch(
      /^node scripts\/release-proof\/prove\.mjs restore-check /,
    );
    expect(jobs["db-bundled"].strategy.matrix.os).toEqual(["ubuntu-24.04", "macos-15"]);
    expect(scriptOf(step("db-bundled", "The suite on the shipped Postgres programs"))).toBe(
      "npm run test:db:bundled",
    );
  });

  it("publishes to npm the proven tarball, by trusted publishing, with provenance, and never twice", () => {
    expect(jobs["publish-npm"].permissions).toEqual({ contents: "read", "id-token": "write" });
    const all = stepsOf("publish-npm");
    expect(all.some((s) => String(s.uses ?? "").startsWith("actions/checkout@"))).toBe(false);
    expect(all.some((s) => /npm pack|pack\.mjs|npm ci|npm run build/.test(scriptOf(s)))).toBe(false);
    const same = step("publish-npm", "It is the tarball the proofs installed");
    expect(same.env.WANT).toBe("${{ needs.pack.outputs.sha256 }}");
    expect(ifBlock(scriptOf(same), 'if [ "$got" != "$WANT" ]; then')).toContain("exit 1");
    const pub = scriptOf(
      step("publish-npm", "Publish with provenance, unless this very tarball is already out"),
    );
    expect(pub).toContain('tgz="$RUNNER_TEMP/package/${FILE}"');
    expect(pub).toContain('npm publish "$tgz" --provenance --access public --tag "$DIST_TAG"');
    const out = ifBlock(pub, 'if [ -n "$have" ]; then');
    expect(out).toContain("exit 1"); // other bytes under this version: fail…
    expect(ifBlock(pub, 'if [ "$have" = "$want" ]; then')).toContain("exit 0"); // …the same bytes: done
    expect(JSON.stringify(release)).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|secrets\.NPM/);
  });

  // The `latest` rule, run rather than read: `latest` moves only on a pushed tag that is not a prerelease.
  it("npm: `latest` only on a pushed tag that is not a prerelease; a prerelease is `next`; a manual run never moves it", () => {
    const s = step("publish-npm", "Choose the dist-tag");
    expect(s.env.VERSION).toBe("${{ needs.version.outputs.version }}");
    const dir = mkdtempSync(path.join(tmpdir(), "postern-dist-tag-"));
    const tagFor = (version: string, event: string) => {
      const out = path.join(dir, `out-${version}-${event}`);
      writeFileSync(path.join(dir, "s.sh"), String(s.run));
      execFileSync("bash", ["-eo", "pipefail", path.join(dir, "s.sh")], {
        env: { PATH: process.env.PATH, VERSION: version, GITHUB_EVENT_NAME: event, GITHUB_OUTPUT: out },
        stdio: "ignore",
      });
      return readFileSync(out, "utf8").trim();
    };
    try {
      expect(tagFor("0.3.0", "push")).toBe("tag=latest");
      expect(tagFor("0.4.0-rc.1", "push")).toBe("tag=next");
      expect(tagFor("0.3.0", "workflow_dispatch")).toBe("tag=release-0.3");
      expect(tagFor("9.9.9", "workflow_dispatch")).toBe("tag=release-9.9");
      expect(tagFor("0.4.0-rc.1", "workflow_dispatch")).toBe("tag=next");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // The owner's decision of 26 December 2026: Postern is installed with npm only, and 0.1.4 is the last
  // image. An image publish must not come back without a new decision, so no job may push one.
  it("publishes no container image: no job pushes, tags or attests one, or may write packages", () => {
    for (const [name, job] of Object.entries(jobs)) {
      const perms = (job.permissions ?? {}) as Record<string, string>;
      expect([perms.packages, perms.attestations], name).toEqual([undefined, undefined]);
    }
    expect(release.permissions).toEqual({ contents: "read" });
    const imageActions =
      /^(docker\/(build-push-action|login-action|metadata-action|setup-buildx-action|setup-qemu-action)|actions\/attest-build-provenance)@/;
    for (const [name, s] of allSteps(release)) {
      expect(String(s.uses ?? ""), `${name}: ${s.name}`).not.toMatch(imageActions);
      expect(scriptOf(s), `${name}: ${s.name}`).not.toMatch(
        /docker (push|build|tag)|buildx (build|imagetools)|skopeo|crane |ghcr\.io/,
      );
    }
  });

  it("proves the move from the last published image, pinned by digest, with the compose file it shipped with", () => {
    expect(jobs["move-from-container"].needs).toBe("pack");
    expect(jobs["move-from-container"].strategy.matrix.runner).toEqual(["ubuntu-24.04", "ubuntu-24.04-arm"]);
    expect(
      step("move-from-container", "Checkout (the proof scripts, and the compose file of v0.1.4)").with[
        "fetch-depth"
      ],
    ).toBe("0");
    expect(
      scriptOf(
        step(
          "move-from-container",
          "Move a throwaway install of the last published image to the npm install",
        ),
      ),
    ).toBe(
      'node scripts/release-proof/prove.mjs container-move --tgz "$RUNNER_TEMP/package/${FILE}" --work "$RUNNER_TEMP/pc" --rest-port 28787 --mcp-port 28788 --project postern-proof-move',
    );
    // The image is the published 0.1.4 by its digest, and the compose file the one of its tag.
    const prove = read("scripts/release-proof/prove.mjs");
    expect(prove).toMatch(/^const LAST_IMAGE =\s*"ghcr\.io\/getpostern\/postern@sha256:[0-9a-f]{64}";$/m);
    expect(prove).toMatch(/^const LAST_COMPOSE_REF = "v0\.1\.4";$/m);
    expect(prove).toMatch(/^const LAST_COMPOSE_SHA256 = "[0-9a-f]{64}";$/m);
    // The old image's schema is pinned (it never changes); how far it is behind is read from the files, so
    // the pin must agree with this repository's own migrations up to that head.
    expect(prove).toMatch(/^const LAST_IMAGE_MIGRATIONS = 17;$/m);
    expect(prove).toMatch(/^const LAST_IMAGE_HEAD = 18;$/m);
    expect(prove).not.toMatch(/LAST_IMAGE_BEHIND/);
    const upToHead = readdirSync(path.join(REPO_ROOT, "db", "migrations")).filter((f) => /^\d{4}_.+\.sql$/.test(f) && Number(f.slice(0, 4)) <= 18);
    expect(upToHead).toHaveLength(17);
  });

  it("every action is pinned to a full commit SHA, every checkout keeps no credentials, in every workflow", () => {
    expect(workflows.size).toBeGreaterThan(2); // guard
    for (const [file, wf] of workflows) {
      const steps = allSteps(wf);
      expect(steps.length, file).toBeGreaterThan(0);
      for (const [job, s] of steps) {
        if (s.uses)
          expect(s.uses, `${file} ${job}`).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/);
        if (String(s.uses ?? "").startsWith("actions/checkout@")) {
          expect(s.with?.["persist-credentials"], `${file} ${job}: ${s.name}`).toBe("false");
        }
      }
    }
  });

  it("no expression is written into a script in the release and CI workflows, and the release reads no cache", () => {
    for (const file of ["release.yml", "ci.yml"]) {
      const steps = allSteps(workflows.get(file)!);
      expect(steps.filter(([, s]) => s.run).length, file).toBeGreaterThan(3); // guard
      for (const [job, s] of steps)
        expect(String(s.run ?? ""), `${file} ${job}: ${s.name}`).not.toContain("${{");
    }
    for (const [job, s] of allSteps(release)) {
      expect(
        Object.keys(s.with ?? {}).filter((k) => /cache/.test(k)),
        `${job}: ${s.name}`,
      ).toEqual([]);
    }
  });

  it("CI runs the database suite on the shipped programs, checks the lockfile, and the whole suite on macOS", () => {
    const ci = workflows.get("ci.yml")!.jobs as Record<string, Job>;
    expect((ci["db-bundled"].steps as Step[]).map((s) => scriptOf(s))).toContain("npm run test:db:bundled");
    const lock = (ci["db-bundled"].steps as Step[]).find(
      (s) => s.name === "The lockfile is the one npm would write",
    )!;
    expect(scriptOf(lock)).toContain("npm install --no-audit --no-fund");
    expect(
      ifBlock(
        scriptOf(lock),
        'if [ -n "$(git status --porcelain -- package.json package-lock.json)" ]; then',
      ),
    ).toContain("exit 1");
    expect(String(ci["test-macos"]["runs-on"])).toMatch(/^macos-/);
    expect((ci["test-macos"].steps as Step[]).map((s) => scriptOf(s))).toContain("npm test");
    // The lifecycle tests start the real database programs: no job may install without them.
    for (const [, s] of allSteps(workflows.get("ci.yml")!))
      expect(scriptOf(s)).not.toContain("--omit=optional");
  });
});

// A rehearsal (docs/runbooks/releasing.md) runs every job of a release on any ref, by hand, and can
// never publish. What decides it is evaluated here for every way the workflow can start, and the
// version job's scripts are run, not read.
describe("a rehearsal runs every proof of a release, and can never publish", () => {
  const PUBLISHES = /\bnpm\s+(publish|dist-tag|unpublish|deprecate|owner|access|token|trust)\b|--provenance/;

  it("the publish job runs on a pushed tag and on a manual run without the input, never in a rehearsal", () => {
    for (const p of PUBLISH) {
      expect("if" in jobs[p], `${p} has no if:`).toBe(true);
      for (const s of STARTS) {
        expect(truthy(evalExpr(String(jobs[p].if), startCtx(s))), `${p}: ${s.name}`).toBe(!isRehearsal(s));
      }
    }
    // A push has no inputs: the input reads as empty there, and the push alone decides.
    expect(render(jobs.version.env.REHEARSAL, startCtx(STARTS[0]))).toBe("");
    expect(STARTS.filter(isRehearsal).length).toBeGreaterThan(0); // guard
  });

  it("only the publish job can publish: no other job has an environment, a token, or a publishing command", () => {
    for (const [name, job] of Object.entries(jobs)) {
      const perms = (job.permissions ?? {}) as Record<string, string>;
      const can =
        "environment" in job ||
        "id-token" in perms ||
        stepsOf(name).some(
          (s) =>
            PUBLISHES.test(scriptOf(s)) ||
            /publish/i.test(String(s.uses ?? "")) ||
            "registry-url" in (s.with ?? {}),
        );
      expect(can, name).toBe(PUBLISH.includes(name));
    }
    expect(PUBLISH).toEqual(["publish-npm"]);
    expect(jobs["publish-npm"].environment).toBe("release");
    expect(stepsOf("publish-npm").some((s) => /\bnpm publish\b/.test(scriptOf(s)))).toBe(true); // guard
  });

  it("no other job has a condition: a rehearsal runs every proof, and a release cannot skip one", () => {
    for (const [name, job] of Object.entries(jobs)) {
      if (!PUBLISH.includes(name)) expect("if" in job, `${name} has an if:`).toBe(false);
    }
  });

  it("every input the workflow reads is declared, and every guard reads the same one", () => {
    const declared = Object.keys((release.on as Job).workflow_dispatch.inputs);
    const read = [
      ...readFileSync(new URL("release.yml", workflowDir), "utf8").matchAll(/\binputs\.([\w-]+)/g),
    ];
    expect(read.length).toBeGreaterThan(2); // guard
    for (const [, name] of read) expect(declared, `inputs.${name}`).toContain(name);
    expect(jobs.version.env.REHEARSAL).toBe("${{ inputs.rehearsal }}");
    expect(jobs["publish-npm"].steps[0].env.REHEARSAL).toBe("${{ inputs.rehearsal }}");
  });

  it("the version job refuses a manual run off a tag unless it is a rehearsal; only a rehearsal skips the tag", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "postern-version-job-"));
    const run = (name: string, s: Start, extra: Record<string, string> = {}) =>
      runStep("version", step("version", name), s, extra, dir);
    const writeVersion = (v: string, lock = v) => {
      writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version: v }));
      writeFileSync(
        path.join(dir, "package-lock.json"),
        JSON.stringify({ version: lock, packages: { "": { version: lock } } }),
      );
    };
    const offTag: Start[] = [
      {
        name: "a manual run on a branch, without the input",
        event: "workflow_dispatch",
        ref: "refs/heads/main",
      },
      {
        name: "a manual run on a branch, rehearsal=false",
        event: "workflow_dispatch",
        ref: "refs/heads/feature",
        set: { rehearsal: false },
      },
      { name: "a push to a branch", event: "push", ref: "refs/heads/main" },
      { name: "a manual run on another tag", event: "workflow_dispatch", ref: "refs/tags/x0.3.0" },
    ];
    try {
      // The first step: on a v* tag, or in a rehearsal; nowhere else.
      const first = "Refuse a run with no version tag to publish";
      for (const s of [...STARTS, ...offTag]) {
        const ok = isRehearsal(s) || s.ref.startsWith("refs/tags/v");
        expect(run(first, s).code, s.name).toBe(ok ? 0 : 1);
      }

      const versionStep = "The package version must equal the tag, and be a plain version";
      writeVersion("0.3.0");
      for (const s of STARTS) {
        const r = run(versionStep, s);
        expect([r.code, r.output.trim()], s.name).toEqual([0, "version=0.3.0"]);
        // A tag that names another version: refused, except in a rehearsal, which compares no tag.
        expect(run(versionStep, { ...s, ref: "refs/tags/v0.3.1" }).code, s.name).toBe(isRehearsal(s) ? 0 : 1);
      }
      // A rehearsal still refuses a version that is not plain, and a lockfile that disagrees.
      for (const s of STARTS) {
        writeVersion("1.0.0-a$(id)");
        expect(run(versionStep, { ...s, ref: "refs/tags/v1.0.0-a$(id)" }).code, s.name).toBe(1);
        writeVersion("0.3.0", "0.2.9");
        expect(run(versionStep, s).code, s.name).toBe(1);
      }

      // The commit is on the default branch: refused off it, except in a rehearsal, which only says so.
      const gitEnv = {
        HOME: dir,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: path.join(dir, "no-gitconfig"),
        GIT_AUTHOR_NAME: "proof",
        GIT_AUTHOR_EMAIL: "proof@example.invalid",
        GIT_COMMITTER_NAME: "proof",
        GIT_COMMITTER_EMAIL: "proof@example.invalid",
      };
      const git = (...a: string[]) =>
        execFileSync("git", a, {
          cwd: dir,
          encoding: "utf8",
          env: { PATH: process.env.PATH, ...gitEnv },
        }).trim();
      git("init", "-q", "-b", "main");
      git("commit", "-q", "--allow-empty", "-m", "on main");
      const onMain = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", onMain);
      git("switch", "-q", "-c", "side");
      git("commit", "-q", "--allow-empty", "-m", "off main");
      const offMain = git("rev-parse", "HEAD");
      const ancestor = "The tag's commit is on the default branch";
      for (const s of STARTS) {
        const at = (sha: string) => run(ancestor, s, { ...gitEnv, GITHUB_SHA: sha, DEFAULT_BRANCH: "main" });
        expect(at(onMain).code, s.name).toBe(0);
        const off = at(offMain);
        expect(off.code, `${s.name}: ${off.log}`).toBe(isRehearsal(s) ? 0 : 1);
        expect(off.log).toContain(isRehearsal(s) ? "::notice::rehearsal" : "::error::");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the publish job's first step refuses a rehearsal, and any need that did not succeed", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "postern-publish-job-"));
    const first = jobs["publish-npm"].steps[0] as Step;
    const needs = (result: (j: string) => string) =>
      JSON.stringify(
        Object.fromEntries((jobs["publish-npm"].needs as string[]).map((j) => [j, { result: result(j) }])),
      );
    try {
      for (const s of STARTS) {
        const ok = run(
          s,
          needs(() => "success"),
        );
        expect(ok.code, `${s.name}: ${ok.log}`).toBe(isRehearsal(s) ? 1 : 0);
        expect(
          run(
            s,
            needs((j) => (j === "db-bundled" ? "skipped" : "success")),
          ).code,
          s.name,
        ).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    function run(s: Start, NEEDS: string) {
      return runStep("publish-npm", first, s, { NEEDS }, dir);
    }
  });
});

// The publish job's last step, run rather than read, against a fake `npm` that gives the answers below one
// after the other (the last one again and again) and a fake `sleep` that only writes down how long it was
// asked to wait. The first real release published, and then this step failed: the registry did not serve
// the new version yet after the five minutes the step waited, and the step had hidden every error text.
describe("the publish job's last check waits for a slow registry, and fails at once on another hash", () => {
  type Answer = { code: number; out?: string; err?: string };
  const BYTES = "the proven bytes of an invented tarball";
  const WANT = "sha512-" + createHash("sha512").update(BYTES).digest("base64");
  const OTHER = "sha512-" + createHash("sha512").update("other bytes").digest("base64");
  const NOT_YET: Answer = {
    code: 1,
    err: [
      "npm error code E404",
      "npm error 404 No match found for version 0.3.0",
      "npm error A complete log of this run can be found in: /invented/_logs/debug-0.log",
    ].join("\n"),
  };
  const REFUSED: Answer = {
    code: 1,
    err: "npm error code ECONNREFUSED\nnpm error FetchError: request to https://registry.example.invalid/postern failed",
  };
  const SERVED: Answer = { code: 0, out: WANT };
  const check = () => step("publish-npm", "The registry serves the proven tarball");

  function runCheck(answers: Answer[]) {
    const dir = mkdtempSync(path.join(tmpdir(), "postern-registry-check-"));
    try {
      const fake = path.join(dir, "fake");
      const bin = path.join(dir, "bin");
      mkdirSync(path.join(dir, "package"));
      mkdirSync(bin);
      writeFileSync(path.join(dir, "package", "postern-0.3.0.tgz"), BYTES);
      answers.forEach((a, n) => {
        const at = path.join(fake, `answer.${n === answers.length - 1 ? "last" : n + 1}`);
        mkdirSync(at, { recursive: true });
        writeFileSync(path.join(at, "code"), String(a.code));
        writeFileSync(path.join(at, "out"), a.out ? `${a.out}\n` : "");
        writeFileSync(path.join(at, "err"), a.err ? `${a.err}\n` : "");
      });
      writeFileSync(path.join(fake, "count"), "0");
      const npm = [
        "#!/bin/sh",
        'n=$(($(cat "$FAKE/count") + 1))',
        'echo "$n" > "$FAKE/count"',
        'echo "$*" >> "$FAKE/npm.args"',
        'a="$FAKE/answer.$n"',
        '[ -d "$a" ] || a="$FAKE/answer.last"',
        'cat "$a/out"',
        'cat "$a/err" >&2',
        'exit "$(cat "$a/code")"',
      ];
      writeFileSync(path.join(bin, "npm"), npm.join("\n") + "\n", { mode: 0o755 });
      writeFileSync(path.join(bin, "sleep"), '#!/bin/sh\necho "$*" >> "$FAKE/sleep.args"\n', { mode: 0o755 });
      const r = runStep(
        "publish-npm",
        check(),
        STARTS[0],
        {
          PATH: `${bin}${path.delimiter}${process.env.PATH}`,
          FAKE: fake,
          RUNNER_TEMP: dir,
          FILE: "postern-0.3.0.tgz",
          VERSION: "0.3.0",
        },
        dir,
      );
      const lines = (f: string) =>
        existsSync(path.join(fake, f)) ? readFileSync(path.join(fake, f), "utf8").trim().split("\n") : [];
      return { ...r, dir, asks: lines("npm.args"), sleeps: lines("sleep.args").map(Number) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  it("a registry that serves the version only after 15 minutes, npm's stated peak, passes; every error text is shown", () => {
    // An empty answer, the version refused again and again, one network fault, and at last the hash.
    const r = runCheck([{ code: 0 }, ...Array<Answer>(58).fill(NOT_YET), REFUSED, NOT_YET, SERVED]);
    expect(r.code, r.log).toBe(0);
    expect(r.asks.length).toBe(62);
    expect(sum(r.sleeps)).toBeGreaterThanOrEqual(15 * 60);
    expect(r.log).toContain(`published: postern@0.3.0 ${WANT}`);
    // Each answer is printed whole when it is new, error text included; the npm log path is left out.
    expect(r.log).toContain("stdout: nothing");
    expect(r.log).toContain("npm error 404 No match found for version 0.3.0");
    expect(r.log).toContain("npm error code ECONNREFUSED");
    expect(r.log).toContain("not served yet, the same answer");
    expect(r.log).not.toContain("A complete log of this run");
    // Each read is anyone's anonymous read of the registry, with a time limit of its own.
    for (const a of r.asks) {
      expect(a).toMatch(/^view postern@0\.3\.0 dist\.integrity /);
      expect(a).toContain(`--userconfig ${r.dir}/anonymous.npmrc`);
      expect(a).toMatch(/--fetch-timeout \d+ --fetch-retries 0/);
    }
  }, 30_000);

  it("another hash fails at once, loudly, without asking again", () => {
    for (const before of [0, 3]) {
      const r = runCheck([...Array<Answer>(before).fill(NOT_YET), { code: 0, out: OTHER }, SERVED]);
      expect(r.code, r.log).toBe(1);
      expect(r.asks.length).toBe(before + 1);
      expect(r.sleeps.length).toBe(before);
      expect(r.log).toContain(`::error::the registry serves postern@0.3.0 with ANOTHER hash: ${OTHER}`);
      expect(r.log).toContain(WANT);
      expect(r.log).not.toContain("published:");
    }
  }, 30_000);

  it("a version never served ends the step by itself after 30 minutes of waiting, with the answers printed", () => {
    const r = runCheck([REFUSED, NOT_YET]);
    expect(r.code, r.log).toBe(1);
    // 30 minutes of waiting, twice npm's stated peak, and one more ask after the last wait.
    expect(sum(r.sleeps)).toBeGreaterThanOrEqual(30 * 60);
    expect(r.asks.length).toBe(r.sleeps.length + 1);
    expect(r.log).toContain("npm error code ECONNREFUSED");
    const end = r.log.slice(r.log.indexOf("::error::the registry did not serve postern@0.3.0"));
    expect(end.length).toBeGreaterThan(50); // guard: the closing error was found
    expect(end).toContain("Do not tag again");
    expect(end).toContain("npm error 404 No match found for version 0.3.0"); // the last answer, again
    // If npm itself hangs, the step's own limit ends it, after the waiting and the reads' own limits.
    const minutes = Number(check()["timeout-minutes"]);
    expect(minutes).toBeGreaterThan(sum(r.sleeps) / 60);
    expect(minutes).toBeLessThanOrEqual(60);
  }, 30_000);
});

describe("the image install", () => {
  it("the image marks itself as the image install, and nothing marks it as the npm install", () => {
    // The npm path sets POSTERN_INSTALL=npm for its gateway, so that the vault's words name the home
    // folder instead of the Docker volume. The image sets `image`: `postern backup --env` runs only where
    // that marker is set, because on an npm install it would read the shell's database address and a
    // key path relative to the working folder.
    const runner = dockerfile.slice(dockerfile.indexOf("AS runner"));
    expect(runner.length).toBeGreaterThan(100); // guard: the runner stage was found
    expect(runner).toMatch(/^ENV POSTERN_INSTALL=image\s*$/m);
    for (const text of [dockerfile, read("docker-compose.yml")])
      expect(text).not.toMatch(/POSTERN_INSTALL[=:]\s*"?npm/);
  });
});
