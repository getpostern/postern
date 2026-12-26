# Setting up your gateway

The whole path, from nothing to an agent reading your life. Budget ten minutes for the gateway itself; each source you connect adds a few more, and the ones that need you to register an app with a provider are the slow part.

If you are an agent doing this on someone's behalf, read [`../setup-with-your-agent.md`](../setup-with-your-agent.md) instead — it is this same path expressed as a contract, with every step marked human or automatable. Its container path was verified end to end on a clean machine.

## 1. Run it

There are two ways to install Postern. Both run the same gateway and the same Console, and both keep the Console and the admin routes on this machine only.

- **With npm: one command.** Choose it when you have Node 22 or later on macOS or Linux. You need no Docker and no settings file. Postern brings its own Postgres and keeps everything in one folder in your home.
- **With the container image.** Choose it when you already run Docker and like it, or when the npm install does not work on the machine: on Alpine, or where only the root user runs programs. It is [below](#with-the-container-image), complete.

### With npm: before you start

**What it needs.** macOS 12 or later, on Apple silicon or Intel. Or Linux with the common C library (glibc), on x64 or arm64. Node 22 or later, with its npm. Nothing else.

**What it costs.** Postern itself is about 8 MB to download and 35 MB on disk. It brings real Postgres programs, built for your machine, as a dependency, and they are most of the rest: about 120 MB to download and 300 MB on disk on a Mac, about 23 MB to download and 58 MB on disk on Linux. An empty database adds about 70 MB. After that, your data grows with what you connect.

**Where it does not work.** In each of these cases Postern says so before it changes anything, and names what works.

| on | do this |
|---|---|
| Windows | not supported. Postern's message points to WSL or the container image; neither is tested on Windows |
| Alpine, or another Linux without glibc | use the container image, or your own Postgres |
| the root user | Postgres does not run as root. Run Postern as a normal user. Or use the container image, or your own Postgres |
| Node older than 22 | install Node 22 or later |
| a system or chip that has no database programs in the package | use your own Postgres, or the container image where it runs (Linux on x64 or arm64) |

### With npm: install and start

To try Postern:

```bash
npx postern
```

To keep it:

```bash
npm install -g postern
postern start
```

**`npx postern` is for a try. `npm install -g postern` is for keeps.** `npx` runs Postern from a cache that npm may clear at any time, so Postern does not make a login entry from an `npx` copy. Both ways use the same home folder, so what you set up with `npx` is still there after you install, and every copy sees and stops the Postern of that folder. If the `npx` copy runs, run `postern restart` after the install: it stops that copy and starts the installed one. If `npm install -g` fails with a permission error, your Node belongs to the whole system: run the install as an administrator (`sudo npm install -g postern`), then run `postern` as your own user, never with `sudo`.

The first start creates the database. That takes a few seconds, and the command says how long each step should take while it runs. Postern then runs in the background, and the command ends with the Console address, the agent address and the home folder.

- **Console:** <http://localhost:8787>, on this machine. From another machine, use the SSH tunnel shown [for the container image](#with-the-container-image): it is the same.
- **MCP edge for agents:** `http://127.0.0.1:8788/mcp` (bearer-gated — nothing reaches it without a key)
- **Health:** `curl -s localhost:8787/healthz` → `{"status":"ok"}`

Postern listens on `127.0.0.1` only, and its database listens on no network address at all. If 8787 or 8788 is already taken, `postern start` says so and changes nothing: set `REST_PORT` or `MCP_HTTP_PORT` in `settings.env` (below) and start again. On a first start the home folder does not exist yet, so make it and the file yourself (`mkdir -p ~/.postern`, then write the line into `~/.postern/settings.env`); Postern keeps a settings file that it finds. Read §3.2 first, because moving `REST_PORT` moves the OAuth redirect this gateway sends to providers.

| command | what it does |
|---|---|
| `postern start`, or `postern` alone | starts Postern in the background. If it already runs, it prints the status and changes nothing |
| `postern stop` | stops the gateway and its database. Nothing of this install keeps running |
| `postern restart` | stops, then starts |
| `postern status` | running or not, the version, the addresses, and where the data is. With `--json`, the same as one JSON object for a program to read. It exits with 0 when Postern runs and 3 when it does not |
| `postern run` | runs Postern in the foreground, in this terminal. The login entry uses it |
| `postern autostart on`, `postern autostart off` | starts Postern at login, or stops doing so (below) |
| `postern backup`, `postern restore <file>` | makes a backup into `backups/` (or the file that `--out <file>` names), or restores one ([`runbooks/backup-restore.md`](runbooks/backup-restore.md)) |
| `postern version` | prints the version |

Every command takes `--home <folder>` (below). A command that refuses before it changes anything exits with 2. Postern's own output goes to the `logs` folder of the home folder.

If the database stops by itself, Postern starts it again. If it stops more than three times in five minutes, Postern stops too, says why in its log, and leaves nothing running. After Postern itself was killed, the next `postern start` cleans up what it left and starts as usual.

### The home folder

Everything that must survive is in one folder: `~/.postern`, unless you name another with `--home <folder>` or the environment variable `POSTERN_HOME`. It is the same folder whichever folder you start the command from. If you choose another one, give its full path and keep it short: Postern refuses a relative path, and a path too long for the database's socket, before it creates anything. It also refuses a home inside a folder that another user owns or that others can write, because they could replace the home under a running install.

Do not put the home folder on a synced or shared drive, such as a cloud folder or a network share. The vault key and the database would be copied to another place, and a database in a synced folder can be damaged.

| in the home folder | what it is |
|---|---|
| `settings.env` | your settings (below) |
| `vault/master.key` | the vault key, which opens every stored credential |
| `pg/data/` | the database |
| `pg/password` | the database's password, made at random on the first start |
| `run/` | the database's socket, and the lock that keeps a second Postern off this folder |
| `runtime/` | on Linux, the library links that the database programs need |
| `logs/` | Postern's output |
| `backups/` | the backups that `postern backup` writes |

**Only your user can read it.** Postern makes the folder so that no other user on the machine can read the files or reach the database. It checks this again at each start, and it refuses a home folder that belongs to another user. The database has no network listener, also not on `127.0.0.1`: only a socket in `run/`.

**The Console is a different matter.** It listens on a loopback port, and every user account on this machine can reach a loopback port. The Console and its admin routes have no sign-in of their own: whoever reaches the port can use them. That is the trust boundary of [`../SECURITY.md`](../SECURITY.md), and it is the same for the container image: the machine and its users are trusted. So do not run Postern on a machine whose other users you do not trust.

**The vault key is the one thing that cannot be replaced.** Lose `vault/master.key` and every stored credential is lost with it: you must connect each source again. Do not move or edit it. To keep a copy, make a backup: `postern backup` holds the key. Keep that file off the machine and private.

### Settings

One file holds every setting: `settings.env` in the home folder, one `KEY=VALUE` per line. Postern writes it with comments on the first start. It holds no secret until you add one, and only your user can read it. A start by hand and a start at login read the same file. Postern does not read settings from your shell's environment, so a variable that you export in your shell changes nothing. After an edit, run `postern restart`.

The keys are the ones that the container image takes from its `.env`. §7 lists the ones people reach for, and [`.env.example`](../.env.example) documents each one in place. Four kinds are different here:

- `POSTGRES_*` and `POSTERN_VERSION` belong to the compose file, and Postern refuses them here.
- `REST_HOST` and `MCP_HTTP_HOST` are refused. No setting widens where Postern listens.
- `PCI_MASTER_KEY_PATH` is refused. The key lives in the home folder.
- `DATABASE_URL` means your own Postgres (below).

A line that Postern refuses, or a name that it does not know (a misspelt one, for example), stops the start with a message that names the line, and nothing changes. `MCP_HTTP_PORT` is 8788 when it is not set, so the agent address works after the one command.

From your shell, Postern keeps only what a program needs to run: `PATH`, `HOME`, the user name, the language and time zone variables, and the temporary folder. Everything else is left out, so a setting goes into `settings.env` or nowhere. `postern run` refuses to run with `NODE_OPTIONS` set. A proxy for the calls to providers is not supported, on this install or on the container image.

### Start at login

`postern autostart on` makes one login entry for this home folder. Postern then starts when you log in, and starts again if it stops with an error. A `postern stop` that you ask for stays stopped. If the start at login is refused (a setting it does not accept, for example), it is not tried again and again: `postern status` shows the reason. `postern autostart off` removes the entry. Run it from an installed copy (`npm install -g postern`): from an `npx` copy it refuses.

- **macOS:** a LaunchAgent in `~/Library/LaunchAgents/`. It also starts Postern at once, if it does not run. After that it starts at login, not at boot. On a Mac that nobody logs in to, turn on automatic login, or Postern waits for the first login.
- **Linux:** a systemd user service. It starts Postern at the next login or boot, not at once. The system runs a user's services only while that user is logged in, unless it keeps them for that user ("linger"). On a server, linger is what keeps Postern running after you log out, and what starts it at boot. `postern autostart on` turns linger on where the system lets your user do that. Where it needs an administrator, it prints the one line to run, which is `sudo loginctl enable-linger <your user name>`. Without it, Postern stops when you log out. `postern autostart off` turns linger off only if `autostart on` turned it on. On a Linux without systemd, `autostart` refuses.

The entry names the `node` on your `PATH` and the installed `postern` command. An update with `npm install -g postern@latest` keeps it working, and so does a Node update by Homebrew. A switch of Node version under a version manager moves both, and `postern status` then reports the login entry as `broken`. Run `postern autostart on` again: it writes the entry anew, with the paths of today.

### Update the npm install

Back up first (`postern backup`). Then:

```bash
npm install -g postern@latest
postern restart
```

The new version changes the database by itself when it starts, as the image does. Your data, your credentials and your agent keys stay, and a login entry keeps working. Until the restart, `postern status` shows the version that runs beside the one that is installed.

Postern does not start on a data folder of another Postgres major, and it does not touch that folder. If a later release moves to a new major, its notes say how to move the data.

### Remove the npm install

```bash
postern autostart off       # only if you turned it on
postern stop
npm uninstall -g postern
```

That removes the program and the login entry. `npm uninstall` deletes no data: the database, the vault key and your settings stay in the home folder. To delete them too, delete the home folder (`rm -rf ~/.postern`). That cannot be undone. Make a backup first if you may want the data again, and copy it out of the home folder, because a backup inside it is deleted with it.

### Your own Postgres

Put `DATABASE_URL=postgres://<user>:<password>@<host>:<port>/<database>` in `settings.env` and restart. Postern then starts no database and uses yours, as the gateway always has: the database must exist, and Postern applies its schema when it starts. Everything else stays the same: the home folder, the vault key in it, the settings and the commands. `postern status` reports `"database": "own"`.

Make this choice before the first start if you can. Data that is already in Postern's own database stays there, and is not moved. `postern restore` restores only into the database that Postern starts; to restore into your own Postgres, use `pg_dump` and `pg_restore`, as [`runbooks/backup-restore.md`](runbooks/backup-restore.md) shows for the container install, with a copy of `vault/master.key` beside the dump.

### With the container image

You need Docker, and a `.env` file with exactly one line in it. No Node install, no other configuration.

```bash
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" > .env
docker compose up -d
```

The compose file pulls the published image, starts Postgres, applies migrations, and serves the gateway plus the Console from one origin. Every port is published on `127.0.0.1` only.

**Write the password to `.env`; do not put it in front of the command.** Compose reads `.env` for every subcommand, and Postgres bakes the value into its data directory on first boot. An inline `POSTGRES_PASSWORD=… docker compose up` generates a fresh password each time you run it: the second `up` cannot authenticate against the database the first one created, and every other compose subcommand fails on the missing variable before it does anything at all.

- **Console:** <http://localhost:8787> — on the gateway machine itself. Running the gate on a headless box (a Mac mini in a closet, a home server)? The Console deliberately never leaves that machine — so from your laptop, tunnel loopback over SSH and browse the same address locally:

  ```bash
  ssh -N -L 127.0.0.1:8787:127.0.0.1:8787 <your-box>   # leave it running, then open http://localhost:8787 here
  ```

  That is the supported way in from another device — the tunnel arrives on the box *as* loopback, encrypted and authenticated by your SSH key. Don't bind the port to the LAN or serve it over a tunnel service instead: the owner's surface answering only on loopback **is** the security model, not a limitation (§ Remote access has the full story).
- **MCP edge for agents:** `http://127.0.0.1:8788/mcp` (bearer-gated — nothing reaches it without a key)
- **Health:** `curl -s localhost:8787/healthz` → `{"status":"ok"}`

Do not lose that `.env` line. Postgres only honours the password on **first** boot — it initialises the data directory — so changing it later against an existing volume points the app at a role that does not exist rather than renaming anything. Keep it alphanumeric too: it is substituted into a connection URL as literal text, and a `/`, `:`, `@`, `?`, `#` or `&` produces a URL that parses wrong. `openssl rand -hex 24` cannot produce one; `openssl rand -base64 32` frequently does.

**Two ports, and they are knobs.** `REST_PORT` (8787) is the Console and the admin surface. `MCP_HTTP_PORT` (8788) is the agent edge. Move either in `.env` if something on your machine already holds it — but read §3.2 first, because moving `REST_PORT` moves the OAuth redirect this gateway sends to providers.

**Never publish 8787 on `0.0.0.0`.** Everything in [`../SECURITY.md`](../SECURITY.md) turns on that one line. The shipped compose file is safe; a hand-written `docker run -p 8787:8787` is not.

### Where your credentials live

Connector secrets — OAuth tokens, app passwords, access URLs — are sealed in an encrypted vault and referenced from the database by an opaque `secret_ref`. They are never stored in a data row and never echoed back by any route.

The vault's master key is autogenerated on first boot and persisted inside the `pci_master_key` volume (mounted at `/app/.pci`). **That volume is not optional and not disposable.** `docker compose down -v` removes it, and every stored credential becomes undecryptable — the gateway will then refuse to boot rather than start green and fail at the first sync. Take a backup before you touch volumes: [`runbooks/backup-restore.md`](runbooks/backup-restore.md), and the whole rationale is in [ADR 0033](specs/decisions/0033-vault-key-fail-closed-boot.md).

On the npm install there is no volume: the key is `vault/master.key` in the home folder, as [The home folder](#the-home-folder) says, and the same fail-closed boot guards it.

### Upgrade to a newer release

This is the container install. For the npm install, see [Update the npm install](#update-the-npm-install).

Back up first, as [`runbooks/backup-restore.md`](runbooks/backup-restore.md) shows. Then, in the folder that holds your `docker-compose.yml`:

```bash
docker compose pull
docker compose up -d
```

The new image changes the database by itself when it starts. You run nothing by hand. If you pin a version in `.env`, change the number first and write it without a `v`, as in `POSTERN_VERSION=0.2.0`. If more than one Postern process uses one database, upgrade them together. The notes of each release say what changes for a running install.

## 2. The shape of a connection

Three nouns, and the Console does all of it for you — but knowing them makes every error message legible.

- A **credential** is one consent: one Apple ID, one OAuth grant, one Plaid Item, one Home Assistant token. Its secret is sealed in the vault.
- A **connector** (a *connection*, in the Console) is one credential × one sector. One credential fans out to as many as it covers — an iCloud app-specific password produces three connections (mail, calendar, contacts) from a single paste.
- The **connection id** is the id every cached row carries. Each Plaid Item is its own credential, so **one bank is one connection**; there is no single "Plaid connector".

The six sectors are `finance`, `health`, `mail`, `contacts`, `calendar`, `home`. They are the unit of permission: a grant names sectors, and a granted sector covers reading *and* acting across every provider in it.

## 3. Connecting your sources

Open the Console and click **Add a source**. The sources fall into four classes with genuinely different effort.

### 3.1 Paste a credential — the easy class

Nothing to register, nothing to approve. You paste one secret and the connections appear.

**SimpleFIN (finance, a small fee).** SimpleFIN Bridge is a paid subscription, by the month or by the year. Sign up at SimpleFIN Bridge, connect your banks there, and it gives you a **setup token** — a long base64 string. Paste it into the Console. The gateway claims it exactly once, converts it to a durable **access URL**, and seals *that*; the setup token is single-use and is never the stored secret. If you already hold a claimed access URL (it looks like `https://…@bridge.simplefin.org/…`), paste that instead — it is detected and sealed directly.

> **Why SimpleFIN is the default and Plaid is the upgrade.** The US has no PSD2, so there is no free, universal, real-bank-data API for US accounts. SimpleFIN is a small paid-by-you bridge with wide coverage and one portable token. Plaid gives better coverage and richer enrichment. A new US or Canada Plaid team starts on a free Trial plan with a lifetime cap of 10 banks; after that, Plaid bills per linked bank. In the EU, Enable Banking is the free successor to GoCardless's free tier (closed to new signups in July 2025). Connect Plaid only for the banks SimpleFIN cannot reach.

**iCloud (mail + calendar + contacts).** In your Apple ID settings, create an **app-specific password** — never your real password, which will not work here and should not be pasted anywhere. Paste the Apple ID and the app-specific password. One credential, three connections, all read-only. The connector talks IMAP for mail, CalDAV for calendar and CardDAV for contacts; see [ADR 0030](specs/decisions/0030-icloud-dav-connector.md).

**Gmail (mail + calendar + contacts).** One Google address and one **app password** connect mail, calendar and contacts, read-only: mail over IMAP, calendar over CalDAV, contacts over CardDAV. You make the app password yourself; Google does not make it for you. In this order:

1. Turn on **2-Step Verification** in your Google Account, at `myaccount.google.com`. This only makes the App-passwords page appear. It does not make a password, and before it is on, no search of the Security page finds that page.
2. Go directly to `myaccount.google.com/apppasswords`, name the password (for example `Postern`) and create it. Google shows it **once**, as 16 lowercase letters in four groups of four. Copy it before you close that window.
3. In the Console: **Add a source** → **Google**, then paste the Google address and the app password. The spaces are fine: they are removed before the password is sent. The form refuses anything that is not shaped like an app password before it is sent anywhere. Never enter your normal Google password there.

A **work or school account** may not allow app passwords (its administrator can turn them off), and an account in Advanced Protection cannot make them. Then use Google sign-in (§3.2). If Google refuses the app password for calendar or for contacts, the answer names that sector and the rest still connect; Google sign-in is the way round for that sector too. Calendar and contacts by app password depend on something Google does not promise. Google documents only Google sign-in for calendar and contacts. An app password opened them on a personal Google account when this was written, and Google does not promise that it keeps working. If Google stops accepting it, connect calendar and contacts with Google sign-in (§3.2).

Postern connects **one Google account by app password at a time**. A new app password for the same address replaces the stored one. Another address is refused while the first account still has connections: to change accounts, disconnect those connections first. A second Google account can be connected with Google sign-in.

If you connected Gmail mail before calendar and contacts came to this path, the Gmail screen offers to add them with the app password Postern already holds: one action, no new password. And when Google sign-in already reads calendar or contacts here, Postern asks whether it is the same Google account before it starts that sector a second time, because an agent would otherwise get every event or contact twice.

> **Gmail is IMAP on purpose, and it stays IMAP.** Moving Gmail onto the Gmail API triggers Google's annual CASA security assessment for every deployment of this software, which is not a cost a self-hosted personal gateway can carry. The Google OAuth app below therefore requests **no** Gmail scope, ever — a test enforces it. See [ADR 0002](specs/decisions/0002-connector-auth-casa-free.md).

**Home Assistant (home).** In Home Assistant, open your profile, then its **Security** tab, and create a **long-lived access token** at the bottom of that tab. Paste it along with your instance URL. Use a LAN address (`http://192.0.2.10:8123`) — an mDNS `.local` name does not resolve from inside a container. This is the one connector that also *acts*: its service catalog is served from the cache and dispatched through `invoke_action`, with the admin and system service domains denylisted from both the catalog and dispatch ([ADR 0003](specs/decisions/0003-ha-action-model.md)).

### 3.2 Bring your own OAuth app — Google, Microsoft, WHOOP

This gateway ships **no shared OAuth client**, and cannot: a confidential client secret embedded in open-source software is not a secret. So you register your own app with the provider once, paste its `client_id` (and secret, where the provider is confidential), and consent to your own app. Nothing about your data touches this project's infrastructure, because there isn't any. ([ADR 0014](specs/decisions/0014-oauth-byo-app-confidential.md).)

> ### The redirect-URI trap — read this before you register anything
>
> Every one of these providers **exact-matches** the `redirect_uri` string. One character off and consent fails with an error that blames a URI you never typed.
>
> **Do not compose the redirect URI by hand, and do not copy it out of this document.** Ask your own gateway what it will send:
>
> ```bash
> curl -s localhost:8787/api/oauth/google/app | grep -o '"redirectUri":"[^"]*"'
> ```
>
> That value is generated by the same function the consent flow calls, so it cannot drift from what is actually sent. The Console's connect screen renders the identical string for copying. Register *that*, verbatim.
>
> On a stock install it is `http://localhost:8787/api/oauth/<provider>/callback`. It **follows `REST_PORT`** — move the port and the registered URI must move with it. The host half is pinned to `localhost` and is never derived from the request, so a proxy or a `127.0.0.1` address bar cannot change it. It is also **never** a `*.ts.net` tailnet name: Google requires DNS-level ownership verification of a redirect's domain, Tailscale owns the `ts.net` zone, and `ts.net` is on the Public Suffix List — so that configuration is not discouraged, it is impossible ([ADR 0035](specs/decisions/0035-public-exposure-is-a-supported-path.md) §D5).

**Google** — Calendar and Contacts, read-only. Use this path when the account cannot make app passwords (§3.1), for a second Google account, or if Google stops accepting the app password for calendar and contacts. It reads only the main calendar; the app password reads every calendar the account lists. When an app password already reads calendar or contacts here, the sign-in connection for that sector starts paused, and its page asks whether it is the same Google account: **Resume as another account**, or disconnect one of the two. Everything happens inside **one** Google Cloud project. First enable the two data APIs there: APIs & Services → Library → **"Google Calendar API"** → Enable, then **"People API"** → Enable — and mind the search results: contacts data comes through the **People API**; the similarly-named legacy "Contacts API" is deprecated, appears first when you search "contacts", and enabling it does nothing. Then configure the **OAuth consent screen** (the modern console names it **Google Auth Platform → Audience**) before anything else — the Clients page refuses to mint a client until one exists. Choose **External** (Internal is only offered to Google Workspace organizations), fill in the app name and contact emails, and — the step that blocks the whole flow if skipped — **add your own address under Test users**: while the app's status is Testing, Google refuses consent for any account not on that list, with *"OAuth access is restricted to the test users listed on your OAuth consent screen."* Then create an OAuth client of type **Web application** and add the redirect URI. Google is a **confidential** client here: paste both the client id and the client secret, or the token exchange fails. At sign-in, two screens deserve forewarning: the *"Google hasn't verified this app"* interstitial (**Continue** is the small link — the prominent button aborts), and the scopes screen, whose **checkboxes start empty** — tick "Select all" or the consent "succeeds" while granting nothing. If a sector then errors with a bare **403 right after a successful consent**, the API for it is not enabled in the client's project — enable it, give Google a minute, and Reconnect.

> **The 7-day re-consent, stated plainly.** A Google Cloud project left in **"Testing"** publishing status expires refresh tokens after **7 days** when sensitive scopes are involved — and Calendar and Contacts are sensitive scopes. Because every user brings their own app, every user meets this. You will re-consent weekly until you move your project's publishing status to **"In production"**, which for a single-user app you own is a form you fill in, not a review you wait on. This is a known cost of the BYO-app model and there is no code-side fix for it.

**Microsoft** — Mail, Calendar and Contacts. On a brand-new personal account, entra.microsoft.com walks you through creating a free Azure (or Microsoft developer) account before **App registrations** appears — budget five minutes and don't be alarmed. Register an app with supported account types **"Any Entra ID Tenant + Personal Microsoft accounts"** (the `signInAudience` covering personal and work accounts), and add the redirect URI under the **"Mobile and desktop applications"** platform — the registration form's dropdown calls the same thing **"Public client/native (mobile & desktop)"**. Microsoft is a **public** client: use PKCE and leave the secret unset. Unlike Google, there is **no API-enabling step and nothing to add under "API permissions"**: the gateway asks for the read scopes at sign-in, and the consent page — *read your mail, read your calendars, read your contacts, maintain access* — is where you grant them.

> **If Microsoft asks you to sign in every day, it is your app registration, not a bug.** A redirect URI registered under the **SPA** platform caps Entra refresh tokens at **24 hours**. The same URI under "Mobile and desktop applications" gets the 90-day rolling refresh. This was diagnosed the hard way; the token-refresh code was correct all along.

**WHOOP** — health. Register an app in the WHOOP developer dashboard with the redirect URI and the read scopes. WHOOP is **confidential-only** (no public client type exists) and it ignores PKCE, so the secret is the only proof — paste both. Its refresh additionally requires the `offline` scope, which the gateway requests for you.

Once the app is configured, click Connect. The gateway builds the authorization URL, you approve in your browser, and the callback creates one connection per sector the granted scopes actually cover. **The consent window is 10 minutes** — the pending PKCE state is held in memory with that TTL and is single-use, so if you wander off mid-consent, start again from the Console. A gateway restart mid-consent also loses it.

### 3.3 Plaid — your own app, then a hosted Link session

Plaid is its own class because it is per-bank and it bills. The full walkthrough is [`runbooks/plaid-onboarding.md`](runbooks/plaid-onboarding.md); the shape is:

1. Create a Plaid developer account and copy your `client_id` and your **Production** secret.
2. Paste them into the Console with the environment (`sandbox` or `production`). Only the exact string `production` leaves the sandbox, so a typo fails safe.
3. Click Connect. The gateway mints a Plaid-hosted Link URL, opens it, and **polls** for the result — there is no embedded widget, no token to paste, and no inbound webhook, which is what makes it work on a loopback-only box. One session can add several banks; each becomes its own credential and its own connection ([ADR 0019](specs/decisions/0019-plaid-hosted-link-onboarding.md)).

You do **not** register a redirect URI with Plaid for this flow. Connections you made previously at `my.plaid.com` do not transfer — Plaid only reads banks linked through this gateway's own Link session.

Bank consent expires roughly annually. The Console shows a per-connection health state and a Reconnect action; disconnecting calls Plaid's `/item/remove` so a removed bank stops billing ([ADR 0020](specs/decisions/0020-plaid-connection-health-and-relink.md)).

### 3.4 Apple Health — your phone pushes to you

Nothing can read Apple Health from off your phone, so this one inverts: the Console mints a per-connection ingest endpoint and a 256-bit secret, and your iPhone POSTs your metrics to it on whatever schedule you set. Postern keeps what your device chooses to send, from the day you start sending it; that is a faithful cache of a push, not a backup of your Health store.

The path that runs in production is the **Health Auto Export** app (App Store; its REST-API automations may need the app's paid tier). Two automations, split by data type, both: Destination **REST API** · URL = your ingest endpoint · header `Authorization: Bearer <your ingest secret>` · Format **JSON** · Export Version **v2** · file length **day** · Aggregate Data **on**, Aggregate Sleep **on**. Automation one exports **Health Metrics** (pick your metrics; cycle tracking and medications are toggles), automation two exports **Workouts** (metadata and routes on). Set the schedule, run one manually, and watch the first rows land in the Console. A hand-built Shortcut POSTing the same payload works too — the template is on the connect screen. One warning: an exported HAE automation JSON contains your live secret and ingest URL — scrub both before sharing one as a sample.

The ingest route is deliberately the one route with no loopback restriction — its per-connection hashed secret is its gate, verified in constant time and fail-closed ([ADR 0008](specs/decisions/0008-push-ingest.md)). To reach it from your phone when you are not at home, see §5.

## 4. After the first sync

**Mail is windowed.** Mail connections cache a **recency window**, 180 days by default, per connection and changeable from the Console. Older mail is not cached — it is reachable on demand by id through `fetch_live` / `get_record`. This is deliberate: an unbounded initial sync of a large mailbox is slow, multi-cycle and fragile, and an agent almost never needs deep archive for context. Growing the window backfills; shrinking it never prunes what is already cached ([ADR 0017](specs/decisions/0017-mail-recency-window.md)).

**Freshness is a derived word, not a timestamp you interpret.** Each connection reports `ok | syncing | stale | unreachable | error | paused | disconnected | never_synced`, computed server-side in exactly one place and served identically to the Console, `describe_context`, and the REST mirror. `unreachable` means a push stream is down and the cache is quietly aging even though the connection looks active ([ADR 0023](specs/decisions/0023-uniform-freshness-state.md)). When something is wrong, `freshness.error` says why and since when, `retrying` says that Postern tries again by itself, and `needs_person` says that Postern knows nothing changes until you act; `alarm` says whether the connection is loud. Only `needs_person` asks you to reconnect. When it is false and the connection is loud, Postern does not know why; a password changed at the source is one possible cause. A connection that keeps failing in passing reads **Retrying**, calmly. It becomes loud (`stale`) once it has failed for longer than the far threshold of its cadence (about two hours for a mail connection, a day for a bank), or once Postern has not heard from it for that long.

**Money is signed and negative means money out.** Every provider is normalized to that rule on write, including account balances — a liability owed is negative everywhere. It is the single most common source of wrong answers, which is why `get_schema` states it per field.

**A source can have entries Postern could not read.** A connection then says how many (`freshness.unreadable`): each such entry keeps what was read before, or is missing if it was never read. Everything else in the connection is read as its state says.

**Poll cadence is yours to set,** per connection, clamped to a floor each connector declares from its own provider's rate limits ([ADR 0025](specs/decisions/0025-sync-cadence-and-webhook-tiering.md)).

## 5. Reaching your gateway from away

The gateway binds loopback on purpose, and "remote access" never means "expose the gateway" — it means putting an authenticated front in front of the three surfaces that were designed for remote use (device ingest, the MCP edge, and the optional REST read mirror).

The blessed path is **Tailscale `serve`**: tailnet-private, end-to-end encrypted, no port forwarding, works behind CGNAT, and the HTTPS private key never leaves your machine. For the Console itself, an SSH tunnel is enough — `ssh -L 127.0.0.1:8787:127.0.0.1:8787 <host>`.

Hosted web clients (claude.ai, ChatGPT) connect from the vendor's own servers and can never reach a tailnet, so they need a genuinely public endpoint. That is **supported and first-class**, never a default and never a side effect: you opt in from the Console's Settings screen, and a gateway whose owner never opts in stays byte-identically loopback-only. Tailscale Funnel is the recommendation because TLS still terminates on *your* machine — a fronting CDN that decrypts at its edge would put your transactions, workouts and mail in plaintext on someone else's network.

Everything about this — the port-443-only constraint, what exactly is exposed, what to harden first, and how to verify it — is in [`runbooks/remote-access.md`](runbooks/remote-access.md). Read it before you publish anything.

## 6. Connecting an agent

### Mint a key

In the Console: **Agents & keys** → **Mint a key**. Name the agent, tick the sectors it may reach, and set an expiry. The key is shown **once** and only its hash is stored — there is no way to recover it later, only to rotate it. You can move the expiry of a live key. You cannot move it on a key that is revoked or has lapsed, because that would let the old key back in: rotate that key instead.

Grants are **default-deny** and **domain-level**: a granted sector covers both reading and acting across every provider in it, and there is no per-connector, per-action or per-call gating. An agent with no sectors connects successfully and is denied on every read; that is the intended shape, not a bug.

### Point a local client at it

Any harness running on your own machine or your own tailnet talks to the MCP edge over HTTP with the key as a bearer token:

```bash
claude mcp add --transport http postern http://127.0.0.1:8788/mcp --header "Authorization: Bearer <your-key>"
```

Cursor and other clients take the same URL and header in their own MCP config. Claude Desktop needs an stdio bridge (`mcp-remote`) in front of the same URL.

### Point a hosted client at it

claude.ai and ChatGPT will not accept a static bearer, so the gateway ships a minimal OAuth 2.1 authorization server on the MCP edge where **your pasted agent key is the login** ([ADR 0029](specs/decisions/0029-mcp-oauth-bridge.md)). It is **off** unless you publish an address, and byte-identical to the non-bridge behaviour when off.

Two things bite here, in this order:

- **Cloud MCP connectors egress on port 443 only.** A Funnel on any other port gets a silent TCP reset before a request leaves the vendor's network: the client says "couldn't reach", and your logs show *nothing at all*, because nothing arrived. This is an observed behaviour, not a published vendor contract — treat it as something that could change in either direction.
- **The published address is an origin, not a URL.** A bare `https://host` — never a path, never a port. A path-carrying value makes the bridge advertise discovery endpoints that 404 on the gateway itself, with every health signal green.
- **The connector URL is that origin plus `/mcp`.** The address you *save* in Postern is the bare origin; the address you *paste into claude.ai* is `https://<host>/mcp` — the Console's connect card shows the exact value to copy. If a connect fails, fix the URL, wait five minutes, and try once: claude.ai caches a failed check for a few minutes, so immediate retries only keep it looking broken.

Give any cloud-facing key an **expiry**. It lives on someone else's infrastructure, and an unexpiring key handed to a cloud service is a credential you can only ever end by noticing. Rotating or revoking the key kills every token derived from it, by design.

### See and stop what an agent asked to be told

An agent can ask your gateway to wake it when something it reads has changed. In the Console, **Agents & keys → Wake-ups** lists every such request, and each agent's page lists its own: what it asks about, the origin it is called at, when it last matched and was last delivered, and whether its calls are failing. A wake-up says how many changes there are, of which kinds, in which sectors and record types, and when; it never carries their content. The agent reads the changes with `get_changes`, under its own key, and only what you allow. Postern tells; it does not act.

- **Pause** stops the calls and keeps the request. When you resume it, the agent is told about what matched in the meantime, at the pace it chose.
- **Remove** ends the request now: no wake-up is sent from it, and Postern tries to tell the agent's address that it ended. The agent can ask again: to stop it for good, revoke its key or take the sector away.
- **A call that fails** is tried again later: after 5 seconds, 30 seconds, 2 minutes and 5 minutes. Then Postern gives up on that wake-up, and the next one covers the same changes. A request whose calls have all failed for 24 hours is suspended until the agent renews it.
- **An open stream** lasts an hour at most; then the agent opens a new one. The list shows only the streams that this gateway process holds. A stream that another Postern process holds (one that an agent started over stdio, or a second server) is not listed: revoking the agent's key ends it within five seconds, and a stdio stream, which has no key, ends when the agent closes it, when its process stops, or after the hour. **End** closes a listed stream and tells the agent why.

An agent can also ask to be told when one of your sources stops delivering, needs you, or delivers again (the event `connections.health`, by poll, by an open stream, or saved with a callback address). The list above shows such a request too, as asking about the health of its connections; pause, resume and remove work on it the same way, and a resumed one tells, once for each connection, the health that changed while it was paused. That wake-up names the connection and one word for its state, only for the sectors the agent's key is granted. It never carries the source's name, the account or the error: the agent reads those in describe_context, under the same grant. Its silence means that nothing changed only up to a bound: Postern tells that a source stopped after that source's own cadence and retries, then within about a minute, and a source that sends when it wants is told quiet only after two days. If Postern itself stops, it cannot tell anyone, so an agent should treat a failing poll or a closed stream as a sign of that.

Postern calls only public `https` addresses. If an agent on your own network has its own `https` name, list its exact origin in **Settings → Private callback origins**. Plain `http`, loopback, this gateway's own addresses (in a container, the container's own), and link-local and cloud metadata addresses stay refused, listed or not. Open streams, each with **End**, are listed under **Agents & keys → Wake-ups** (above), not here.

## 7. Optional configuration

On the container install, everything above works with the single `POSTGRES_PASSWORD` line you already wrote. For anything else, add lines to that same `.env` — `.env.example` documents every variable in place, with the trap attached, so copy the ones you need out of it rather than over the top of your password. On the npm install, the same lines go into `settings.env` in the home folder, with the four differences that [Settings](#settings) lists. The ones people actually reach for:

| variable | why |
|---|---|
| `POSTGRES_PASSWORD` | required on the container install; no default. The npm install has no such line |
| `REST_PORT` / `MCP_HTTP_PORT` | something else holds 8787 / 8788 — and see the redirect-URI trap |
| `PCI_MASTER_KEY` | you want to hold the vault key yourself instead of letting it autogenerate. Base64 of exactly 32 bytes, and it must be set **before** first boot |
| `REST_ALLOWED_HOSTS` | you reach the Console through a hostname the gateway would otherwise reject. This widens what is *accepted*; it adds no identity check. A proxy in front must pass on the original `Host` header with its port (nginx: `proxy_set_header Host $http_host;`, not `$host`), or the Console's changes are refused as cross-site |
| `MCP_PUBLIC_URL` | the headless equivalent of publishing from the Console |
| `HA_URL` | headless Home Assistant address; the per-connection field in the Console is the better path |

Console-configured provider credentials are stored in the database with their secrets sealed, and they **win** over the environment. The `*_OAUTH_CLIENT_ID` / `PLAID_*` variables exist as a headless fallback for deployments that never open a UI.

## When something is wrong

- **The Console 404s but `/healthz` is fine.** The built Console assets are not where the server looked. It says so once on stderr with the path it tried; `PCI_CONSOLE_DIR` overrides it.
- **Consent fails with a redirect mismatch.** The registered URI is not byte-identical to what the gateway sends. Re-read it from `GET /api/oauth/:provider/app` and compare character by character — scheme, host, port, path, no trailing slash.
- **"Provider not configured" (400) on connect.** No client id is resolvable — neither a Console-saved app nor the environment fallback.
- **A source shows an error and asks you to reconnect.** The source refused the password or the consent. Postern then stops polling that connection and tries once a day, so that a wrong password is not sent hundreds of times. After you fix it at the source, press **Sync now** on the connection's page, or reconnect. For a bank at Plaid, re-approve it and keep the connection's page open until it says that the re-approval finished.
- **A source shows `unreachable` while everything looks connected.** A push stream is down and retrying; the cache is aging. That word exists precisely so this stops being invisible.
- **The gateway refuses to boot after a restore or a volume change.** The vault key cannot open the sealed rows. The message names the key id and the first failing reference. Check `PCI_MASTER_KEY_ID` first — a diverged *label* is the most common cause, and the key itself is usually fine.
- **You want to see everything the gateway holds.** `GET /api/export` returns the whole store, unscoped, from loopback. Erase is a real hard delete and it is not reversible ([ADR 0012](specs/decisions/0012-data-control-plane.md)).

On the npm install:

- **A `postern` command refuses and changes nothing** (exit code 2). Its message says why and what works instead; [With npm: before you start](#with-npm-before-you-start) lists the cases.
- **`postern status` says that Postern does not run, right after a start.** The newest file in the home folder's `logs/` says why.
- **The database programs are missing.** Another package manager left out Postern's optional dependencies. Postern says so and gives the line that installs them again.
- **A setting has no effect.** Postern reads only `settings.env`, never your shell. Put the line there, then `postern restart`.
- **Postern stops when you log out of a Linux server.** Linger is off: run the administrator line that `postern autostart on` printed.
- **Postern did not start at login.** `postern status` says why the start at login was refused.
