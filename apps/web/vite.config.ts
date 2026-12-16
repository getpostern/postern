import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { gzipSync } from "node:zlib";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve as resolvePath } from "node:path";

// The Console is a thin client over the local REST edge. The typed RestClient
// (src/api/client.ts) issues SAME-ORIGIN RELATIVE requests by default
// (GATEWAY_URL = ""), so this dev proxy is what carries `/api` and `/healthz` from
// the dev server to the loopback-bound gateway.
//
// `changeOrigin: false` preserves the dev-server Host header so the forwarded
// request arrives with a loopback Host — which is what the `localOnly` routes
// check (src/rest/host-allowlist.ts). It has NOTHING to do with the OAuth
// redirect_uri: that is PINNED server-side to PCI_PUBLIC_BASE_URL and
// `callbackUrl(_ctx, provider)` ignores its ctx entirely (ADR 0014, ADR 0035 §D4),
// so the same literal is sent from every origin. The comment that used to claim
// otherwise here is what produced #102 §2's wrong premise.
// ── Precompression ────────────────────────────────────────────────────────────────────────────────
// The gateway serves this dist itself (src/rest/static.ts) — there is no nginx in front of it, and
// `tailscale serve` terminates TLS without compressing. So the build lays a gzip sibling beside every
// text asset and the static edge serves it when the client advertises gzip: the ~556 kB bundle leaves
// as ~174 kB, at zero runtime CPU and with an exact content-length (a runtime gzip stream would cost
// both). node:zlib does it — deliberately NO new dependency, so no licence surface (ADR 0036).
//
// The extension set must stay in step with COMPRESSIBLE_EXTENSIONS in src/rest/static.ts: a type the
// edge negotiates but the build skips just serves identity bytes (harmless), while a type the build
// compresses but the edge never negotiates is dead weight in the image.
const PRECOMPRESS_EXTENSIONS = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".svg", ".txt"]);

/** Below this, the gzip header costs more than the saving is worth and the sibling is skipped. */
const PRECOMPRESS_MIN_BYTES = 1024;

function everyFileUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? everyFileUnder(join(dir, e.name)) : [join(dir, e.name)],
  );
}

function precompress(): Plugin {
  let outDir = "";
  return {
    name: "postern-precompress",
    apply: "build",
    configResolved(config) {
      outDir = resolvePath(config.root, config.build.outDir);
    },
    // closeBundle, not writeBundle: every asset (including anything copied from public/) is on disk.
    closeBundle() {
      let files = 0;
      let from = 0;
      let to = 0;
      for (const file of everyFileUnder(outDir)) {
        if (!PRECOMPRESS_EXTENSIONS.has(extname(file).toLowerCase())) continue;
        const raw = readFileSync(file);
        if (raw.byteLength < PRECOMPRESS_MIN_BYTES) continue;
        const gz = gzipSync(raw, { level: 9 }); // build time, so buy the slowest/smallest setting
        if (gz.byteLength >= raw.byteLength) continue; // never ship a sibling that is not a saving
        writeFileSync(file + ".gz", gz);
        files += 1;
        from += raw.byteLength;
        to += gz.byteLength;
      }
      this.info(`precompressed ${files} file(s): ${from} B → ${to} B on the wire`);
    },
  };
}

export default defineConfig({
  plugins: [react(), precompress()],
  build: {
    rollupOptions: {
      output: {
        // One vendor chunk for the dependency half of the bundle (react, react-dom, react-router,
        // @tanstack). It changes only when a dependency does, so its content hash — and the year-long
        // immutable cache entry behind it — survives every deploy of our own code. The PAGE chunks
        // come from the React.lazy imports in src/App.tsx; rollup splits those on its own.
        manualChunks(id) {
          return id.includes("node_modules") ? "vendor" : undefined;
        },
        // Every page group's entry module is `pages/<group>/index.ts`, so rollup's default naming
        // gives seven indistinguishable `index-<hash>.js` files. Name them for the group instead —
        // the build table and the network waterfall then SAY which route pulled what, which is the
        // only way to check the split by eye. Naming only; the grouping is still rollup's, and it
        // must stay that way: forcing a chunk per directory would drag `pages/sources/model` (which
        // the Gatehouse imports) into the sources chunk and pull that whole group onto the first paint.
        chunkFileNames(chunk) {
          const m = /\/src\/pages\/([^/]+)\/index\.tsx?$/.exec(chunk.facadeModuleId ?? "");
          return m === null ? "assets/[name]-[hash].js" : `assets/page-${m[1]}-[hash].js`;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:8787", changeOrigin: false },
      "/healthz": { target: "http://127.0.0.1:8787", changeOrigin: false },
    },
  },
});
