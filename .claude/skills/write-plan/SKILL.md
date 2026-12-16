---
name: write-plan
description: Write the plan for a feature or a larger fix before it is built. Load when a change needs more than one sitting, touches a contract, or could be built in more than one way.
---

# Writing a plan

A plan goes in `docs/specs/<name>.md`, or in the issue when it is short. A small fix needs neither: if you already know the exact edit, make it.

**State the problem, not the code.** The person or agent who builds it chooses the design. In this project the worst defects from a plan were in the part where the plan dictated the answer, because nobody questioned it.

| Put in | Leave out |
|---|---|
| The problem, and proof that it is real: steps to reproduce, output, `file:line` | The lines to change |
| Who has this problem, beyond one person's setup | Names of functions and types |
| What must be true at the end, and an example that must still fail | A script of tests |
| Limits that bind: an ADR, a licence, the trust boundary in `SECURITY.md` | Values picked in advance |
| What the change will not do | |
| Traps that already cost somebody time | |

**Check that a hard promise is possible before you write it.** For security, speed or availability, run one small probe on a normal install and put the result in the plan. One feature here was built three times because its promise could not be kept behind a tunnel that hides who is calling.

**Decide what you can.** Where there is a sensible default, choose it and give the reason. Ask only about a real choice with no default.

A decision that limits future work also needs an ADR in `docs/specs/decisions/`.

**This file is public.** Describe what people need in general words. Evidence from one person's data stays out.
