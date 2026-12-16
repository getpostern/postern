---
name: review-change
description: Review a branch or pull request before it is merged. Load when you are the reviewer, yours or an outside contributor's.
---

# Reviewing a change

Assume the change is wrong and try to prove it. The author's description is a claim to test, not evidence. Report what you find; do not fix it, because a reviewer who repairs the code stops looking for what is broken.

## Order of work

1. **Read the issue or the plan before the diff.** Judge the code against what it was meant to do, not against what you would have built.
2. **Read the diff for private details.** A name, a machine, an address, an amount or a message from somebody's real data does not belong in this repository, in a commit message or in a fixture. Look at hostnames in test files yourself: the automatic check skips those. A push has already published it, so say so at once.
3. **For an outside change, read every line before you run any of it.** Installing it or running its tests runs its code on your machine. Look first at `package.json` scripts, new dependencies and their licences, lockfile changes, workflow files and shell scripts.
4. **Run it yourself.** The commands are in the `verify` skill. Give the real numbers. "Tests pass" without a run is not a result.
5. **Break it on purpose.** Remove the fix, invert the condition or restore the old value, and confirm that the test for it fails. A test that still passes proves nothing, and that is a finding.
6. **Follow the changed paths to their callers.** The expensive defects here were between two parts that were each correct alone. Run the steps in sequence against a real Postgres.

## What to look for

These have each cost a fix here:

- **A failure that looks like an honest empty.** Zero rows, a caught exception or a `?? []` must not hide "we could not read the source". The failure is stored on the connection (`last_error`, `stream_state`) and reaches the person and the agent.
- **A connector that was only tested against a fake.** At least one test uses a captured real response with the personal values replaced.
- **A late write that undoes a person's action.** A slow sync that started before a pause or a revoke must not bring the connection back.
- **A setting that changes a column and nothing else.** Check the cursor, the timer and the cached values that depend on it.
- **A lookup by a key that came from an agent.** Use `Object.hasOwn` or a `Map`, and try `__proto__` and `constructor`.
- **A wide delete in a test.** Deleting from `users` or `provider_credentials` removes every row below it.
- **A test that checks that something exists, not that it is right.**

## Verdict

One of three, with the commands you ran and what they printed:

- **BLOCK**: a concrete failure, from input to wrong result, reproduced where the code can run. Also block when an important question is still open: a wrong block costs one round, and a merged defect costs more.
- **SHIP WITH NITS**: correct, with small points that do not hold the merge.
- **SHIP**.

If the same kind of blocker comes back a second time, the requirement may be impossible in the way people really run this. Stop and question the requirement, not the code.
