# Runbook — releasing

One tag publishes both ways to install Postern: the container image (`ghcr.io/getpostern/postern`) and the npm package (`postern`). The workflow is [`.github/workflows/release.yml`](../../.github/workflows/release.yml). Neither is published unless every proof in it passed. Releases are made only by this workflow: a pack or a publish in a checkout is refused, and a package packed by hand from a working tree is never a release.

## Cut a release

1. On a branch, set the version. It lives in `package.json` alone; npm writes the same number into `package-lock.json`:

   ```bash
   npm version 0.3.0 --no-git-tag-version
   ```

   The version must be plain: digits, dots, and at most a prerelease label of letters, digits and `-` (`0.4.0-rc.1`). The workflow refuses anything else.

2. Commit, open a pull request, and merge it into `main` when CI is green.

3. Tag the merge commit on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag v0.3.0
   git push origin v0.3.0
   ```

   The workflow refuses a tag that does not equal `package.json`'s version, and a tag on a commit that is not on `main`.

4. Watch the run. When both publish jobs are green, the release is out.

**The `latest` rule, the same on npm and on the image:** `latest` moves only on a pushed tag that is not a prerelease. A prerelease (`v0.4.0-rc.1`) goes to npm's `next` tag, and the image gets no `latest`. A manual run never moves `latest` on either: it is a re-run or a repair, often of an older tag. If a repair should become the latest, move it by hand: `npm dist-tag add postern@<version> latest` (with your two-factor code), and for the image `docker buildx imagetools create -t ghcr.io/getpostern/postern:latest ghcr.io/getpostern/postern:<version>`.

**Security fixes in dependencies.** The npm package bundles its whole dependency tree, exactly as tested, so a fix in a dependency reaches people only through a new Postern release: update the lockfile, and release. `npm audit` on a person's machine cannot change a bundled package.

## What the workflow proves before it publishes

- **version** — the tag is a plain version, equals `package.json` and the lockfile, and its commit is on `main`.
- **pack** — packs once, the only way the package is packed (`scripts/release-proof/pack.mjs`). The bundled dependencies are installed in a folder of their own by `npm ci --omit=dev --ignore-scripts`, where no build tool and no install script runs.
- **check-package** — on a fresh machine: what the tarball holds, nothing private in it, and every bundled file byte for byte the file of the registry's tarball whose hash the lockfile holds. Then the scrub check on the unpacked files.
- **proof** — the packed file, installed into an empty folder and as a read-only global install, on Linux x64 and arm64 and macOS on Apple silicon and Intel, with Node 22, 24 and 26. Each install lives a whole life: start, Console, agent key, agent call, stop, start, hard kill, start, backup, restore, wrong vault key.
- **proof-scripts-off** — the same with no install script run (npm 12 on Linux).
- **proof-root** — a start as root is refused and creates nothing.
- **backup-for-move** and **restore-moved** — a backup made on macOS restores on Linux, and the reverse.
- **image-build** — the image, built once per platform and pushed by digest, with no tag, to the private staging package `ghcr.io/getpostern/postern-proof`.
- **container-move** — on each platform, that very digest runs as a throwaway container install, and its data moves to the npm install.
- **db-bundled** — the whole database suite on the database programs the npm package ships.

**publish-npm** publishes the tarball that the proofs installed (its sha256 is checked). **publish-image** puts the release tags on an index made of the two tested digests; nothing is built again. Then it attests that index.

## A release that was published half

**What it looks like.** One publish job is green and the other is red. Or a job failed after its registry took the upload. The cause is usually outside the code: a registry outage, an expired setting, a permission.

**How to finish it.** Fix the cause, then re-run the failed jobs of that run. Or start the workflow by hand (**Actions → release → Run workflow**) with the same tag as the ref. Every proof runs again. Then each publish job looks first:

- **npm:** if `postern@<version>` is already out with the same integrity hash, the job passes without publishing. If it is out with other bytes, the job fails.
- **image:** if `ghcr.io/getpostern/postern:<version>` exists and its `org.opencontainers.image.revision` label is this commit, the job puts the tags on it again and attests it, and nothing new is pushed. If the label names another commit, the job fails.

Nothing is ever overwritten, and a run by hand never moves `latest`.

**What not to do.** Do not delete and push a tag again on other code: npm refuses a version a second time, and the image job refuses another commit under that version. If the code must change, release the next version.

## Settings only the owner can make

The workflow cannot set these itself. Without them it still runs, but the protection they give is missing. npm refuses to publish until the first one is set.

1. **npm trusted publisher.** On npmjs.com, sign in as the owner of `postern`. Open the package, then **Settings → Trusted Publisher → GitHub Actions**, and fill in:
   - Organization or user: `getpostern`
   - Repository: `postern`
   - Workflow filename: `release.yml`
   - Environment name: `release`
   - Allowed actions: **npm publish**

   Save. npm checks nothing when you save; a mistake shows only at the first publish. A new configuration must complete its first publish within 2 days, or it expires: then delete it and make it again.

2. **npm: no tokens.** In the package's **Settings → Publishing access**, choose **Require two-factor authentication and disallow tokens**. Trusted publishing does not use tokens, so it goes on working.
3. **GitHub environment `release`.** In the repository, **Settings → Environments → New environment** `release`. Under **Deployment branches and tags**, choose **Selected branches and tags**, then add a rule of type **Tag** with the pattern `v*`. Both publish jobs run in this environment. A run from a branch cannot reach it.
4. **Tag ruleset on `v*`.** **Settings → Rules → Rulesets → New ruleset → New tag ruleset**. Target: tags matching `v*`. Turn on **Restrict creations**, **Restrict updates** and **Restrict deletions**. Put only the repository admins in the bypass list.
5. **Ruleset on `main`.** **New branch ruleset**, target: the default branch. Turn on **Restrict deletions**, **Block force pushes**, **Require a pull request before merging**, and **Require status checks to pass** with the CI checks (`build-and-test`, `db-bundled`, `test-macos`, `scrub`).
6. **Read-only workflow token.** **Settings → Actions → General → Workflow permissions**: choose **Read repository contents and packages permissions**. Leave **Allow GitHub Actions to create and approve pull requests** off. The jobs that write ask for it in the workflow.
7. **Approval for outside contributors.** On the same page, under **Approval for running fork pull request workflows from contributors**, choose **Require approval for all external contributors**.
8. **GHCR Actions access.** At `https://github.com/orgs/getpostern/packages/container/postern/settings`, under **Manage Actions access**, add the repository `getpostern/postern` with the role **Write**. After the first release, do the same for the package `postern-proof`, and keep that package **private**: it holds the untested images of every release. Their untagged digests can be deleted there after a release.

## The first publish

The name `postern` already exists on npm, as a placeholder version that the owner published. So the trusted publisher (setting 1) can be set **before** the first real release. Set it, then push the first tag within 2 days.

If npm refuses the publish (`ENEEDAUTH`, `E404`, or "no trusted publisher found"):

1. Compare every field of setting 1 with this runbook, letter for letter: the workflow is `release.yml`, the environment is `release`, and **npm publish** is ticked.
2. If more than 2 days have passed since you saved it, delete the configuration and make it again.
3. Check that the job ran npm 11.5.1 or later. The job prints the version and refuses an older one.
4. Check that `repository.url` in `package.json` is still `git+https://github.com/getpostern/postern.git`.
5. Re-run the failed job. It is safe: the npm job publishes only if the version is not out yet.

Do not publish from a laptop to get past it. That version would have no provenance, and it would not be the tarball the proofs installed.
