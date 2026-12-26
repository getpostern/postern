# Postern

**The Personal Context Gateway.** Connect the sectors of your life once — finance, health, mail, contacts, calendar, home — and reach them from *any* agent through one surface. Read them, and act on them where the source allows.

Postern runs on your own machine, and there is nothing in the middle: no account, no sign-up, no model provider in the loop, no correlation across your domains behind your back. Each agent gets its own key, and a key reaches only the sectors you grant it.

**[getpostern.com](https://getpostern.com)** has the live demo. **[docs.getpostern.com](https://docs.getpostern.com)** has a guide for each source, screen by screen.

## Set it up

Postern runs on any computer that stays on — the one in front of you, or a spare machine at home. Two ways in.

### With your agent

This is the path Postern was built for. Point your coding agent — Claude Code, Cursor, Codex, anything that can read files and run commands — at [`setup-with-your-agent.md`](setup-with-your-agent.md) and say:

> Follow https://raw.githubusercontent.com/getpostern/postern/main/setup-with-your-agent.md and set Postern up for me.

That file is a contract, not a tutorial — every step marked human or automatable, every command read from the gateway's own source, the container path executed end to end by a first-time user's agent on a clean machine. The agent does about 95% of getting Postern running. You do the parts only you can: signing in to your accounts and approving what they share. Secrets go into Postern's own screens, never into the chat.

### By hand

You need [Node](https://nodejs.org) 22 or later, on macOS or Linux. Then it is one command. It fetches Postern with a database of its own, and starts it:

```bash
npx postern
```

Now open **<http://localhost:8787>** in your browser. That page is the Console — your gate's control room. It walks you through connecting your first source, and [the field guides](https://docs.getpostern.com) walk every provider screen by screen, with pictures.

![The Postern Console — the Gatehouse of a real gate: four sources connected, seven connections, nothing stale](docs/assets/console-gatehouse.png)

*The Gatehouse — a real gate with four sources connected, everything freshly synced. This is `localhost:8787` once your first sources are in.*

Things worth knowing:

- **`npx` is for a try.** It runs Postern from a cache that npm may clear. To keep Postern, and to start it at login, install it: `npm install -g postern`, then `postern start`. Your data stays in `~/.postern` either way.
- **The download is mostly the database.** Postern itself is about 8 MB. Its database programs add about 120 MB on a Mac (300 MB on disk), or about 23 MB on Linux (58 MB on disk). Windows, Alpine and the root user are not supported this way.
- **Using it from another machine?** The Console answers only on its own machine, by design. `ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 <your-box>` brings it to your laptop; everything else — your phone's health data, hosted agents like claude.ai and ChatGPT — goes over [Tailscale](https://tailscale.com), all opt-in. [`docs/SETUP.md`](docs/SETUP.md) § Remote access walks each tier.
- **What did you just install?** The gateway, the Console, and real Postgres programs built for your machine. Everything Postern keeps is in `~/.postern`, which only your user can read. Postern listens only on `127.0.0.1`, and its database on no network address at all.

**Prefer Docker?** Install [Docker](https://docs.docker.com/get-docker/) first (free; its site walks you through it). After that it's three lines and about five minutes — fetch Postern, give its database a password of its own, start everything:

```bash
git clone https://github.com/getpostern/postern.git && cd postern
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" > .env
docker compose up -d
```

- **The password line** writes a safe random password into `.env`, where every later start finds the same one — the database keeps the first password it is ever given.
- **What did you just install?** One published, signed image (`ghcr.io/getpostern/postern`) and a database, listening only on `127.0.0.1`. Only `docker-compose.yml` is truly needed — download that one file if you would rather not clone.

Building from source instead? `docker-compose.dev.yml` carries the `build:` key, and [`CONTRIBUTING.md`](CONTRIBUTING.md) has the rest. The complete self-host path — every provider, every trap — is [`docs/SETUP.md`](docs/SETUP.md).

One ask: if you get it running, say what broke — [open an issue](https://github.com/getpostern/postern/issues) for anything, even a paper cut. Early reports decide what gets fixed first.

## What it removes

Postern is best understood by what stops being your problem.

- **API discovery.** Every provider is a different API with a different auth dance and a different idea of which direction money flows. Today an agent pays that cost at *runtime*, guessing field names and discovering sign conventions by getting them wrong. Postern pays it once, in code, and publishes a typed schema with the traps written down.
- **Per-agent re-integration.** Every new agent currently re-does the whole integration: its own OAuth app, tokens, connectors, permission model. With Postern you connect a source once and mint a scoped key; the next agent gets the same context in one step, under the same grants and audit trail.
- **The harness ceiling.** When the integration lives *in* the harness, leaving the harness means leaving the context. Postern is harness-agnostic on purpose: swap agents, add a second one, move clients — context, capabilities, permissions and log stay put, because they were never inside the agent.

What it deliberately does **not** do: no LLM runs inside the gateway, no cross-domain correlation, no derived facts written back into your store. It is a faithful cache and a dispatcher. The agent reasons; Postern authenticates, normalizes, stores, serves, and dispatches.

## Your agent can ask what changed, or be told

Your agent no longer has to read everything again to find the difference. It can ask Postern what changed since it last looked. It can also ask to be told when something changes.

**Ask.** `get_changes` lists the records that appeared, changed, were removed or came back since the agent's last call. For a changed record, it gives the old and new value of each field that changed. The agent keeps the cursor from each answer and sends it back next time.

**Be told.** Postern tells the agent with a message called a wake-up. The agent asks for wake-ups with the methods of the MCP Events extension, in one of three ways:

- It polls with `events/poll`, and gets a wake-up only when there is something to tell.
- It holds a stream open with `events/stream`.
- It saves a request with `events/subscribe`, and Postern calls an `https` address that the agent names.

It can ask for wake-ups about two things:

- `changes.matched` says that records the agent's key lets it read have changed. The agent can narrow it to some sectors, some kinds of change, or a condition written as a `query` filter, such as mail from one sender.
- `connections.health` says that a source stopped delivering, needs you to act, or delivers again. The agent gets one word for each connection, such as `stopped` or `needs_person`.

**What it is told.** A wake-up never carries the content: no amount, no subject, no sender, no account name. A wake-up about changes says how many there are, of which kinds, and in which sectors. A health wake-up gives each connection's id and its word. The agent reads the rest itself, with `get_changes` and `describe_context`. It reads under its own key, and it sees only what that key allows.

**The limits.**

- Nothing here is real time. Postern sees a change when it syncs the source. It sends at most one wake-up per interval, and the agent chooses the interval.
- Postern tries to tell, and does not promise that the agent heard. If the agent misses a wake-up, it still finds the change at its next `get_changes`.
- To be told, an agent client must support the MCP Events extension on MCP revision `2026-07-28`. Any agent client can ask with `get_changes`.
- Postern calls only public `https` addresses. It calls an address on your own network only when you list its origin in the Console. You see every saved request in the Console, and you can pause or remove it. When you revoke a key, its requests and streams end.

[`docs/SETUP.md`](docs/SETUP.md#see-and-stop-what-an-agent-asked-to-be-told) shows your side of this. [`SECURITY.md`](SECURITY.md#postern-now-calls-addresses-that-an-agent-names) states every rule for the calls that Postern makes.

## Three properties

- **One place.** One surface, one grant. A granted sector covers reading *and* acting across every provider in it.
- **Lightning fast.** Reads come from a local cache in milliseconds. `fetch_live` is the one read path that touches a source, and actions add no gateway overhead around the single unavoidable dispatch.
- **Harness-agnostic.** MCP, REST, or whatever comes next — every edge is an adapter over the same eight core primitives. There is never a second implementation.

## The agent surface

Eight primitives, not a tool per question. The MCP adapter maps 1:1 onto them; the REST mirror serves the reads.

| primitive | what it does |
|---|---|
| `describe_context()` | connected sectors + per-connection freshness and one health word |
| `get_schema(sector?)` | the queryable objects and fields per sector, with the semantics notes |
| `query({sector, where?, select?, limit?})` | structured read, fields validated against the schema, results capped |
| `get_record(sector, id)` | drill to the raw source record |
| `get_changes({cursor?, since?, sectors?, kinds?})` | what changed since your last call: records that appeared, changed, were removed, came back or got a new id, from a bounded record of changes |
| `fetch_live` | bounded live pull beyond the cache — sector sync-now or per-record drill |
| `list_actions(sector?)` | the cache-served action catalog (connectors that support acting) |
| `invoke_action(...)` | dispatch one action to the source (deterministic target resolution) |

`query`, `get_record` and `get_changes` are always cache-only. `query` reads **one** sector — there are no cross-sector joins, by design; an agent fans out and correlates on its own side. Being told uses the methods of MCP Events, which are not tools. [Your agent can ask what changed, or be told](#your-agent-can-ask-what-changed-or-be-told) describes them.

From the agent's side it looks like this — one gate, three agents each holding its own key, every read landing in the owner's ledger:

[![Three agents at one gate — claude reads a week of recovery against the calendar, a second agent correlates across sectors, a third asks for finance and is refused at the gate — while the ledger records every passage.](docs/assets/gate-demo.gif)](https://getpostern.com)

*The live demo, exactly as it runs at [getpostern.com](https://getpostern.com).*

## What connects today

| source | how you connect it | sectors | screen by screen |
|---|---|---|---|
| SimpleFIN | paste a setup token | finance | [field guide](https://docs.getpostern.com/connect/simplefin) |
| Plaid | your own Plaid app + a hosted Link session | finance | [field guide](https://docs.getpostern.com/connect/plaid) |
| iCloud | Apple ID + an app-specific password | mail, calendar, contacts | [field guide](https://docs.getpostern.com/connect/icloud) |
| Gmail | your Google address + one app password | mail, calendar, contacts | [field guide](https://docs.getpostern.com/connect/gmail) |
| Microsoft | your own OAuth app | mail, calendar, contacts | [field guide](https://docs.getpostern.com/connect/microsoft) |
| Google | your own OAuth app: for an account that cannot make app passwords, a second Google account, or if Google stops accepting the app password | calendar, contacts | [field guide](https://docs.getpostern.com/connect/google) |
| WHOOP | your own OAuth app | health | [field guide](https://docs.getpostern.com/connect/whoop) |
| Apple Health | a Shortcut on your iPhone pushes to your gateway | health | [field guide](https://docs.getpostern.com/connect/apple-health) |
| Home Assistant | instance URL + a long-lived token | home | [field guide](https://docs.getpostern.com/connect/home-assistant) |

Google calendar and contacts by app password depend on something Google does not promise: an app password opened them on a personal Google account when this was written, but Google documents only Google sign-in for them. If Google stops accepting it, connect calendar and contacts with Google sign-in.

Home Assistant is the one that also **acts**, through `invoke_action`. Adding a source is a connector plus a schema-registry entry and a migration — never a control-plane change; see [`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

The whole gateway is **open source under [Apache-2.0](LICENSE)** — the engine, every connector, both agent edges, the Console. There is no paid version and no hosted version. Apache rather than copyleft for one reason: a connector or an agent written against this gateway should be publishable by anyone, on any terms, including inside a closed product.

Contributions are inbound under the same license, by DCO sign-off — see [`CONTRIBUTING.md`](CONTRIBUTING.md). The Postern name and door mark are **not** licensed with the code; see [`TRADEMARK.md`](TRADEMARK.md).

## A note on `PCI_` and `pci`

Environment variables and the default database name still carry a `PCI_` / `pci` prefix from the project's working name. Renaming them would break every existing install, so they stay. If you see `PCI_MASTER_KEY` or a `pci` database, that is Postern.

## Where the detail lives

| you want | read |
|---|---|
| you *are* an agent, connecting to someone's gate | [getpostern.com/for-agents](https://getpostern.com/for-agents) |
| to know exactly what is trusted, and what is not | [`SECURITY.md`](SECURITY.md) |
| to reach your gateway from away | [`docs/runbooks/remote-access.md`](docs/runbooks/remote-access.md) |
| to know *why* something has the shape it has | [`docs/specs/decisions/`](docs/specs/decisions/) — the ADRs, indexed |
| the architecture end to end | [`docs/architecture.html`](docs/architecture.html) |
