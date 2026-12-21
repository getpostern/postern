import { defineConfig, configDefaults } from "vitest/config";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Exclude the harness's transient agent worktrees (.claude/worktrees/*) so a main-tree
// `npm test` never discovers and re-runs the same suites copied inside them.
export default defineConfig({
  test: {
    // Fail-closed preflights: run ONCE before any test module and abort the whole run. TWO of them,
    // so "my run aborted before any test" is not always the database: (1) DATABASE_URL pointing at a
    // non-disposable database (anything not matching /_test$/i, absent PCI_TEST_DB=1), and (2)
    // apps/web's own dependencies not installed, whose remedy is `npm ci --prefix apps/web` (#94).
    // Read the thrown sentence — each names its own fix. See vitest.globalSetup.ts +
    // docs/specs/decisions/0015-test-db-isolation.md.
    globalSetup: ["./vitest.globalSetup.ts"],
    // …and the publish pipeline's emitted public tree (release/out/, gitignored): it carries its own
    // full suite, which the pipeline runs INSIDE the tree with the tree's own installed deps. Collected
    // from the private root it double-runs 2700+ tests at best and, with the tree's deps absent, turns
    // every bare `npm test` after a `publish.sh` run into dozens of ENOENT-red suites that look like
    // real failures. This excludes only the generated ARTIFACT — never apps/web or any authored suite.
    // `dist` is named here because vitest 4 took it out of its own defaults.
    exclude: [...configDefaults.exclude, "**/dist/**", ".claude/**", "**/.claude/**", "release/out/**"],
    // A vault key that a test makes goes to a directory outside the repository, never to the default
    // `.pci/master.key` of the working tree: any suite that seals a secret or a get_changes cursor without
    // a key of its own would otherwise write one there. One path per machine user, so runs do not pile up
    // files; creating it is safe when several runs race (src/secrets/key.ts, loadOrCreateKeyFile). A suite
    // that needs its own key still sets PCI_MASTER_KEY or PCI_MASTER_KEY_PATH itself.
    env: { PCI_MASTER_KEY_PATH: join(tmpdir(), "postern-test-vault", "master.key") },
  },
});
