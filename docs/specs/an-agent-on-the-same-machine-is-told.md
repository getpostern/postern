<!-- SPDX-License-Identifier: Apache-2.0 -->

# An agent on the same machine is never told

## The problem

An agent asks Postern to tell it by a call to an address (the webhook way of MCP Events). The agent runs on the same machine as Postern and has an `https` address there, for example through a tunnel or a local TLS proxy that ends on the machine's own network address. The person listed that origin under **Settings → Private callback origins**. Postern accepts the request and then never delivers: every attempt ends as `connection_refused`, with no connection made.

The agent is not told, the person sees a healthy install, and nothing says why. With the npm install this is the common case, not an edge: the people this project is for run their agent beside Postern.

## Evidence

Seen on a real install on 27 December 2026, minutes after it moved from the container install to the npm install, with the same data and the same saved requests.

1. In the container install the agent was told. After the move, four attempts of one wake-up ended `connection_refused`, and the agent made no call.
2. From the same machine, a plain TCP connect to the callback origin's address and port succeeds, from a shell and from a job of the login system.
3. Read in the code: `mayConnect` in `src/wake/address.ts` refuses every address of this machine's own interfaces, whatever the list says, and `src/wake/sender.ts` records a refusal before a connection as `connection_refused`.
4. `SECURITY.md` states the rule and its reason: Postern's own admin API trusts loopback, and in the old container install it listens on all addresses inside the container, so the rule keeps a callback from reaching it; "No setting lifts it, not even a listed origin."
5. Why the move changed the result: inside a container, "this machine" is the container. The host's network address was not the container's own, so a listed origin on it was called. As a native process, the host's address is Postern's own.
6. On the npm install the admin edge and the agent edge listen on the loopback address only (`src/bootstrap.ts`, `src/mcp/http.ts`; a test pins it, and `settings.env` refuses a bind address). Nothing of Postern listens on a non-loopback address of the machine.

Confirm 3 to 6 in the code before you change anything.

## Who has this problem

Everyone who runs their agent on the same machine as an npm install and has it told by a call to an address. Being told by a poll or by a stream is not affected.

## Acceptance

1. **An agent on the same machine can be told by a call to an address,** when the person listed its origin, and its address is one of this machine's own that is not loopback. The saved requests of an install that moved from the container install deliver again with no act by the agent.
2. **Postern's own edges are never reached by a callback,** by any address, name, port, redirect or listed origin: not the Console and admin port, not the agent port, not the bundled database. This holds on the npm install, in an image that a person built (where the edges listen on all addresses inside the container), and with a person's own bind settings where those exist. A test must fail for each way in if the rule is loosened.
3. **Loopback stays refused, listed or not.** So do link-local, metadata, unspecified, multicast and the reserved ranges, and every form that carries one of them.
4. **Without a listed origin nothing changes.** An address of this machine is private: it is called only for an origin on the person's list.
5. **The person is told what they allow.** When they list an origin that resolves to this machine, the Console says so in plain words before it is saved, and says what it means: any program that answers at that origin on this machine can be called.
6. **A delivery that is refused by the rules is visible to the person as that,** not as a receiver that is down. The person can see, for a saved request, that its address is not allowed and what to do. An agent or a caller still learns nothing more than today about the machine or its network.
7. **The verification and budget rules are unchanged.** Nothing is sent before the address agreed; the budgets per key stand.

## Constraints that bind

- **ADR 0046, decision 6, and the "Postern now calls addresses that an agent names" part of `SECURITY.md`.** This plan changes one sentence of a published security rule. The change needs a dated addendum to ADR 0046 and the matching change of `SECURITY.md`, `docs/SETUP.md` and the Console's own words. A claim in a doc that the code makes false is a defect.
- **The rule protects an admin API that has no sign-in of its own.** The design note must say, for each of Postern's edges and each install kind, why a callback cannot reach it after the change, and name what it rests on: the bind address, the port, the Host allow-list, the cross-site gate, TLS. A proxy on the same machine that forwards to Postern's own port is the hard case: say what stops a callback through it, and what does not.
- **No new setting that widens a bind, and no way for an agent to add to the list.** The list is set only from the Console.
- **What a caller learns stays as it is** (`SECURITY.md`, "a caller learns nothing").
- **Everything is an adapter over core; no model; no new dependency.**
- **Tests run only against a throwaway database.** Never use ports 8787 or 8788 in a test.
- **The repository is public.** No real name, address or network in code, tests, docs or commit messages.

## What this plan does not do

- It does not allow loopback, plain `http`, or an address the person did not list.
- It does not change the poll or the stream way.
- It does not change the old container image.

## Traps already paid for

- **"This machine" depends on where Postern runs.** The same origin was allowed in a container and refused natively. Tests of the address rules must set the machine's interfaces through the existing seam, for both shapes.
- **A refusal recorded as `connection_refused` hid the cause for the person** on the day this was found. The record must let the owner tell "not allowed" from "nobody answered", without telling a caller.
- **A name is checked and then connected to by number.** Keep it so: one lookup, every address judged, no second lookup.
- **An IPv4 address carried in an IPv6 form** is judged as itself too. A machine's own address in a carried form must not slip through, and must not be wrongly refused when it is allowed.
- **A test that cannot fail.** For every rule, break it and see a test go red. The existing test "Postern's own admin API is never reached" must still fail when the protection is removed, for every way in it names.
- **macOS and the home network.** A program that the login system starts may not reach the local network until the person allows it once in the system's privacy settings. A check that passes from a shell can fail under the login entry. This plan does not fix that; do not mistake it for this fault.

## How the work is done

One builder writes a short design note first, `an-agent-on-the-same-machine-is-told.design.md`: the rule it proposes in one paragraph, the table of edges and install kinds with what protects each, the hard case of a local proxy, the words of the ADR addendum and of the Console, and the tests. The build starts after the note is read. Then one correctness review and one security review.
