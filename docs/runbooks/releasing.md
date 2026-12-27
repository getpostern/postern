# Runbook — releasing

One tag publishes Postern: the npm package `postern`. The workflow is [`.github/workflows/release.yml`](../../.github/workflows/release.yml). Nothing is published unless every proof in it passed. Releases are made only by this workflow: a pack or a publish in a checkout is refused, and a package packed by hand from a working tree is never a release.

No container image is published any more. Version 0.1.4 is the last image. The Dockerfile and the compose files stay in the repository for the container installs that still run; the release proves that such an install moves to the npm install. No job of the release may push an image: a test fails if one does.

## Cut a release

1. On a branch, set the version. It lives in `package.json` alone; npm writes the same number into `package-lock.json`:

   ```bash
   npm version 0.3.0 --no-git-tag-version
   ```

   The version must be plain: digits, dots, and at most a prerelease label of letters, digits and `-` (`0.4.0-rc.1`). The workflow refuses anything else.

2. Commit, open a pull request, and merge it into `main` when CI is green.

3. If the release workflow, the release proof (`scripts/release-proof/`) or the Node lines it tests changed since the last release, rehearse the merge commit on `main` first (see [Rehearse a release](#rehearse-a-release)), and tag only when the rehearsal is green.

4. Tag the merge commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag v0.3.0
   git push origin v0.3.0
   ```

   The workflow refuses a tag that does not equal `package.json`'s version, and a tag on a commit that is not on `main`.

5. Watch the run. When `publish-npm` is green, the release is out.

**The `latest` rule:** `latest` moves only on a pushed tag that is not a prerelease. A prerelease (`v0.4.0-rc.1`) goes to npm's `next` tag. A manual run never moves `latest`: it is a re-run or a repair, often of an older tag. If a repair should become the latest, move it by hand: `npm dist-tag add postern@<version> latest` (with your two-factor code).

**Security fixes in dependencies.** The npm package bundles its whole dependency tree, exactly as tested, so a fix in a dependency reaches people only through a new Postern release: update the lockfile, and release. `npm audit` on a person's machine cannot change a bundled package.

## Rehearse a release

A rehearsal runs every job of a release on GitHub's runners, on any branch of this repository, and publishes nothing:

```bash
gh workflow run release.yml --ref <branch> -f rehearsal=true
```

Or **Actions → release → Run workflow**: choose the branch and tick **Rehearsal**.

**When.** Before the tag, whenever the workflow, the proof or the Node lines changed. A real release runs every proof again, so a rehearsal is not needed when none of them changed.

**What runs.** Everything a release runs, on the same runners: the version job, the pack, the check of the tarball and the scrub, the whole proof matrix, the restores across systems, the move from the 0.1.4 image, and the database suite on the shipped programs. The version job still refuses a version that is not plain and a lockfile that disagrees. It does not compare the version with a tag, since there is none, and it only reports whether the commit is on `main`.

**What never runs.** `publish-npm` is skipped: it never enters the environment `release`, never asks for a token, and nothing reaches npm. A test in `src/packaging.release.test.ts` fails if it could run in a rehearsal.

**What a green rehearsal proves.** That this commit's tarball passes every proof on every system the release covers. It does not prove the publish: not trusted publishing (npm's trusted publisher, the environment's rules, the token exchange), not the dist-tag, not the registry check after the upload, and not the tag comparison. Those run only in a real release. If one of them fails, see [A release that stopped half way](#a-release-that-stopped-half-way).

**The first rehearsal.** GitHub starts a workflow by hand only when the workflow file is on the default branch. So the first rehearsal of a new or changed release workflow runs after the merge, on `main`, before the tag. Once the file is on `main`, any branch can be rehearsed.

A manual run without `-f rehearsal=true` is a real release run: it is refused unless its ref is a `v*` tag.

## What the workflow proves before it publishes

- **version** — the tag is a plain version, equals `package.json` and the lockfile, and its commit is on `main`.
- **pack** — packs once, the only way the package is packed (`scripts/release-proof/pack.mjs`). The bundled dependencies are installed in a folder of their own by `npm ci --omit=dev --ignore-scripts`, where no build tool and no install script runs.
- **check-package** — on a fresh machine: what the tarball holds, nothing private in it, and every bundled file byte for byte the file of the registry's tarball whose hash the lockfile holds. Then the scrub check on the unpacked files.
- **proof** — the packed file, installed into an empty folder and as a read-only global install, on Linux x64 and arm64 and macOS on Apple silicon and Intel, with Node 22, 24 and 26. Each install lives a whole life: start, Console, agent key, agent call, stop, start, hard kill, start, backup, restore, wrong vault key.
- **proof-scripts-off** — the same with no install script run (npm 12 on Linux).
- **proof-root** — a start as root is refused and creates nothing.
- **backup-for-move** and **restore-moved** — a backup made on macOS restores on Linux, and the reverse.
- **move-from-container** — a throwaway install of the last published image, 0.1.4 (pinned by digest, with the compose file of its tag), moves to the npm install the way `docs/SETUP.md` describes, on Linux x64 and arm64. The restored install must apply the ten migrations that 0.1.4 lacks, open the stored credential, accept the agent key made in the old install, and read its data back through the agent port.
- **db-bundled** — the whole database suite on the database programs the npm package ships.

**publish-npm** publishes the tarball that the proofs installed (its sha256 is checked). It runs on a pushed tag or a manual run on a tag, never in a rehearsal.

## A release that stopped half way

**What it looks like.** `publish-npm` is red although every proof is green, or it failed after the registry took the upload. The cause is usually outside the code: a registry outage, an expired setting, a permission.

**How to finish it.** Fix the cause, then re-run the failed job of that run. Or start the workflow by hand (**Actions → release → Run workflow**) with the same tag as the ref; every proof runs again. The publish job looks first: if `postern@<version>` is already out with the same integrity hash, it passes without publishing. If it is out with other bytes, it fails. Nothing is ever overwritten, and a run by hand never moves `latest`.

**What not to do.** Do not delete and push a tag again on other code: npm refuses a version a second time. If the code must change, release the next version.

## Settings only the owner can make

The workflow cannot set these itself. Without them it still runs, but the protection they give is missing. npm refuses to publish until the first one is set.

1. **npm trusted publisher.** On npmjs.com, sign in as the owner of `postern`. Open the package, then **Settings → Trusted Publisher → GitHub Actions**, and fill in:
   - Organization or user: `getpostern`
   - Repository: `postern`
   - Workflow filename: `release.yml`
   - Environment name: `release`
   - Allowed actions: **npm publish**

   Save. npm checks nothing when you save; a mistake shows only at the first publish. A new configuration must complete its first publish within 2 days of saving, or it expires: then delete it and make it again.

2. **npm: no tokens.** In the package's **Settings → Publishing access**, choose **Require two-factor authentication and disallow tokens**. Trusted publishing does not use tokens, so it goes on working.
3. **GitHub environment `release`.** In the repository, **Settings → Environments → New environment** `release`. Under **Deployment branches and tags**, choose **Selected branches and tags**, then add a rule of type **Tag** with the pattern `v*`. The publish job runs in this environment. A run from a branch cannot reach it.
4. **Tag ruleset on `v*`.** **Settings → Rules → Rulesets → New ruleset → New tag ruleset**. Target: tags matching `v*`. Turn on **Restrict creations**, **Restrict updates** and **Restrict deletions**. Put only the repository admins in the bypass list.
5. **Ruleset on `main`.** **New branch ruleset**, target: the default branch. Turn on **Restrict deletions**, **Block force pushes**, **Require a pull request before merging**, and **Require status checks to pass** with these checks: `build-and-test`, `db-bundled`, `test-macos` (from `ci.yml`) and `scrub` (from `scrub-gate.yml`).
6. **Read-only workflow token.** **Settings → Actions → General → Workflow permissions**: choose **Read repository contents and packages permissions**. Leave **Allow GitHub Actions to create and approve pull requests** off. The publish job asks for the one thing it needs (`id-token: write`) in the workflow.
7. **Approval for outside contributors.** On the same page, under **Approval for running fork pull request workflows from contributors**, choose **Require approval for all external contributors**.

## The first publish

The name `postern` already exists on npm, as a placeholder version that the owner published. So the trusted publisher (setting 1) can be set **before** the first real release. Set it, then push the first tag within 2 days.

If npm refuses the publish (`ENEEDAUTH`, `E404`, or "no trusted publisher found"):

1. Compare every field of setting 1 with this runbook, letter for letter: the workflow is `release.yml`, the environment is `release`, and **npm publish** is ticked.
2. If more than 2 days have passed since you saved it, delete the configuration and make it again.
3. Check that the job ran npm 11.5.1 or later. The job prints the version and refuses an older one.
4. Check that `repository.url` in `package.json` is still `git+https://github.com/getpostern/postern.git`.
5. Re-run the failed job. It is safe: the npm job publishes only if the version is not out yet.

Do not publish from a laptop to get past it. That version would have no provenance, and it would not be the tarball the proofs installed.
