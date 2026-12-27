# Runbook — backup & restore

Your gateway's durable state is two things that are **useless apart**:

- the **AEAD master key** — decrypts the secrets vault (`secrets.ciphertext`);
- the **Postgres database** — holds the sealed vault rows, every credential, connector, grant, and the whole normalized cache.

The key without the database decrypts nothing; the database without the key is an opaque blob, because every token, password and access URL in it is sealed. **Losing the master key is total, unrecoverable data loss** — every source has to be re-authenticated from scratch.

So a backup is **one archive containing both**, and that archive is as sensitive as the key itself. Write it `0600`, keep it off the box, and treat it exactly like the credentials it contains — because that is what it is.

Postern makes and reads this archive itself, with one command each way. The last two parts are for a person who still runs the old Docker install: how to move it to the npm install, and the old backup procedure that the move replaces.

---

## Back up and restore Postern

Postern's own commands make the backup and restore it. They need no Docker and no program that is not in the package.

### Back up the npm install

```bash
postern backup
```

It works while Postern runs and while it is stopped. It writes one file, `postern-backup-<UTC time>.tar.gz`, into the `backups` folder of the home folder, and only your user can read it. `--out <file>` names another file; its folder must exist, and a backup never replaces a file that is there. `--stdout` writes the archive to standard output, and it is refused when that is a terminal. Sent to a file, the file is made readable by you alone. Sent into a pipe, Postern says to make the file at its end private (`umask 077` before, or `chmod 600` after). A refused backup writes nothing, but with `--stdout > file` the shell has already made an empty file: it is not a backup.

**It is consistent, or it is not made.** The backup reads the whole database as one snapshot. In that snapshot it checks that the vault key opens the stored credentials. If the key does not open them, it refuses and writes nothing. Ctrl-C during a backup removes what was written so far and leaves nothing behind.

**The file holds the vault key, so it is a secret.** It is as sensitive as every credential in it, and the last line that the backup prints says so. Copy it off the machine, to a place that is private. A backup that stays in the home folder is lost with the machine, and it is deleted with the home folder.

**The settings file is not in the backup.** The backup says so too. Copy `settings.env` yourself, and keep that copy private as well: if a provider's app secret is set there (a `*_OAUTH_CLIENT_SECRET` or `PLAID_SECRET`), a restore without it has sign-ins that cannot renew.

**If you hold the key yourself** (`PCI_MASTER_KEY` in `settings.env`), the archive does not hold it, and the backup says that the new install needs the same setting before its first start. Keep the value yourself, apart from the archive.

Scheduling and off-box storage are yours to arrange: Postern ships no schedule and no remote target.

### What the npm archive holds

- `manifest.json`: the format version, the Postern version, the database changes that were applied (each with its checksum), the tables with their columns and row counts, the sequences, where the key comes from, and whether the archive holds it
- `vault/master.key`, when the key is a file
- `data/<table>.copy`: one file for each table, in the text format of Postgres's `COPY`

The format is the same on every system and chip. A backup made on a Mac restores on Linux, and a backup made on Linux restores on a Mac.

### Restore the npm install

`postern restore` works only into a home folder that has no database yet, and only while Postern is stopped. The home folder may not exist yet: the restore makes it. It never writes over a data folder or a vault key. On a new machine:

```bash
npm install -g postern                        # the version of the backup, or a newer one
postern restore postern-backup-<stamp>.tar.gz
```

What `postern restore` does, in order:

1. It reads what the backup holds. A backup made by a newer Postern is refused with the words "update Postern first", and nothing changes. A backup made by an older Postern is fine.
2. It builds the database as the backup had it, in a staging folder, and loads the data into it.
3. Only then does it move the database into place and write the key. A failure before this step, or a Ctrl-C, leaves the home folder as it was.

Then it says what the install now holds: where the vault key is, how many agent keys, OAuth clients and wake-up requests came with the backup, and whether the install is published to the internet. Read those lines. **A restore makes the backup file this whole install**: its data, its stored credentials, its agent keys and its published address. So restore only a backup that you made yourself.

**Put your settings back before the first start.** The restore makes no `settings.env`. Copy the file from the old home into the new one (only your user may read it: `umask 077` first, or `chmod 600` after). If it is not there at the first start, Postern writes a file with comments only, and the settings you had are not used. Keep `REST_PORT` as it was, or the OAuth redirect address changes ([`../SETUP.md`](../SETUP.md) §3.2). If you hold the key yourself, `PCI_MASTER_KEY` must be in the file before the first start, or Postern refuses to start. Then:

```bash
postern start
```

At this start, Postern applies the database changes that are newer than the backup, and the vault gate checks the key. A wrong key is refused loudly, and Postern does not start ([ADR 0033](../specs/decisions/0033-vault-key-fail-closed-boot.md)).

**If you already started Postern on that machine,** the restore refuses, because the home folder has a database. If you connected nothing there, stop it and move that home folder aside (`mv ~/.postern ~/.postern-unused`). Then restore, and delete the folder you moved only once the restored install works. Or restore into another home folder with `--home <folder>`.

**Verify — do not trust a clean start.** `postern status --json` must report `"running": true` and `"healthy": true`. That proves the database answers, not that the key matches the vault. So open the Console, pick a connection, and **sync it now**: a sync opens that connection's sealed credential, which is the only end-to-end proof that the key and the data belong together. Every connection returning to `ok` is the real green light.

An agent that follows changes with `get_changes` is told after a restore that its position is not one this store gave (`status: reset`). It reads the current state again and goes on from the new position. This is expected (ADR 0042).

**Your own Postgres.** `postern restore` restores only into the database that Postern starts. To back up and restore your own Postgres, use its own `pg_dump` and `pg_restore`, with the vault key beside the dump.

---

## Moving from the Docker install

The container image is no longer published and gets no updates: 0.1.4 is the last one. A Docker install keeps running as it is, and these steps move it to the npm install. Your data, your credentials, your agent keys and grants, and your agents' wake-up requests all move: they are rows in the database, and the vault key travels in the archive. The new install can be on the same machine or on another one, of another system or chip.

The move needs no new image. A one-off container of your old image already has the database address and the vault key volume; `npx` fetches the new backup command into that container for the one run. The release proof runs these steps against the published 0.1.4 image.

1. **Install Postern with npm** on the machine that will run it, and do not start it yet. Note the version that it prints:

   ```bash
   npm install -g postern
   postern version
   ```

2. **Stop the old gateway**, so that it does not sync again and two installs never use your sources at the same time. The database keeps running. From the folder that holds your `docker-compose.yml`:

   ```bash
   docker compose stop app
   ```

3. **Make the backup in a one-off container of the old image.** Put the version from step 1 in place of `<version>`. The file holds the vault key, so it is made under a tight `umask`:

   ```bash
   ( umask 077; docker compose run --rm -T -e POSTERN_INSTALL=image -e npm_config_omit=optional --entrypoint npx app -y postern@<version> backup --stdout --env </dev/null > postern-backup.tar.gz )
   ```

   It must exit 0; a refused backup leaves an empty file. The container needs to reach the npm registry. `POSTERN_INSTALL=image` tells the command that it runs in a container install, which the old image does not say by itself; `--env` then takes the database address and the vault key from that container's own settings, so the key comes from the volume, never from a stale copy on the host. `npm_config_omit=optional` leaves out the database programs, which this one run does not need.
4. **Stop the rest of the Docker install:** `docker compose stop`. Leave its volumes alone: they hold the old data and the other copy of the vault key, and the stopped install is your way back.
5. **Restore** on the machine where you installed Postern in step 1. If that is another machine, copy the archive there in a private way, for example with `scp`.

   ```bash
   postern restore postern-backup.tar.gz
   ```

6. **Copy your settings by hand.** Put the lines that you set in `.env` into `settings.env` in the home folder, as [Restore the npm install](#restore-the-npm-install) says, except `POSTGRES_*` and `POSTERN_VERSION`, which Postern refuses there. Carry a provider's app secret too, if you set one in `.env`. Keep `REST_PORT` and `MCP_HTTP_PORT` as they were. Then the OAuth redirect address and the agent address stay the same, and nothing changes at your providers or in your agents' settings.
7. **Start and check:** `postern start`, then the checks in [Restore the npm install](#restore-the-npm-install). At this first start, Postern applies the database changes that are newer than your old install; you run nothing by hand. Your agents' keys work as before. If the vault key does not match the data, the start fails and `postern status` says that Postern does not run. To go back before the next step: `postern stop`, then `docker compose start`.
8. **Stop the old containers for good** once the new install works: `docker compose down`. That removes the containers and keeps the volumes. **`docker compose down -v` deletes the old data and the old vault key.** Run it only after you have checked the new install and hold the backup file off the machine.

---

## The old container install

Everything from here to the end is for a person who still runs the Docker install (image 0.1.4 or older) and needs a backup or a restore of it before the move. The move above replaces this procedure: it makes one archive that the npm install restores. A backup made here (a key and a `pg_dump`) restores only into a container install or into a Postgres of your own.

### ⚠️ Read this before you back anything up

**On the container install, the master key lives inside a Docker volume, not in your checkout.**

`docker-compose.yml` mounts the named volume `pci_master_key` at `/app/.pci`, and the gateway writes its key to `/app/.pci/master.key` (32 bytes, mode `0600`) on first boot. That file is the only copy.

Two ways this goes wrong, both of them quiet:

- **Backing up a host-side `./.pci/master.key`.** A checkout may contain one from a non-Docker run, or you may create one by hand expecting it to be read. It is a **different key**. Pair it with a dump taken from the container and you get an archive that restores cleanly, boots, and then fails — because the key and the vault do not match. Always take the key **from the running container or from the volume**, never off the host disk.
- **`docker compose down -v`.** The `-v` deletes named volumes, including this one. There is no recovery: every sealed credential in your database becomes undecryptable. **Never run it.** Use `docker compose down` to stop the stack; the data survives.

The gateway now refuses to boot when the key it resolves cannot open the vault, rather than starting green and failing later at the first sync ([ADR 0033](../specs/decisions/0033-vault-key-fail-closed-boot.md)). That turns a silent restore failure into a loud one — but its scope is deliberately narrow, so a real read is still the verification that counts. See "Verify" below.

#### Which custody are you in?

- **Gateway-managed (the default).** You never set `PCI_MASTER_KEY`, so the gateway generated a key and persists it in the `pci_master_key` volume. **The volume is the key.** Everything below assumes this case.
- **Self-managed.** You set `PCI_MASTER_KEY` in `.env` (base64 of exactly 32 bytes). There is nothing in the volume to capture: the key is the value in your `.env`, and backing it up means **storing that value out of band** — in a password manager, not beside the dump. Skip the key-capture step below and skip the key-seeding step on restore; just make sure `PCI_MASTER_KEY` (and `PCI_MASTER_KEY_ID`, if you set one) are in `.env` before the gateway's first boot on the new machine.

---

### Take a backup

Run these from the directory holding your `docker-compose.yml` and `.env`. The gateway can stay up; see "Consistency" for when it must not.

**1. Capture the master key from the running container** — not from the host, not from your checkout.

```bash
mkdir -p ./backup-staging && chmod 700 ./backup-staging
docker compose exec -T app cat /app/.pci/master.key > ./backup-staging/master.key
chmod 600 ./backup-staging/master.key

wc -c < ./backup-staging/master.key      # MUST print 32 — anything else means you captured the wrong thing
shasum -a 256 ./backup-staging/master.key # note this; you will check it again at restore
```

If the app container is stopped, read the volume directly instead — same bytes, no running container needed. Resolve the volume's real name first (Docker prefixes it with your project name); this is the same idiom the restore below and [`key-rotation.md`](key-rotation.md) use:

```bash
KEYVOL=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/.pci"}}{{.Name}}{{end}}{{end}}' \
  "$(docker compose ps -aq app)")

docker run --rm -v "$KEYVOL":/k alpine cat /k/master.key > ./backup-staging/master.key
```

**2. Dump the database.** `-Fc` is Postgres's custom format, which `pg_restore` needs.

```bash
docker compose exec -T db pg_dump -U pci -d pci -Fc > ./backup-staging/pci.dump
```

Substitute your own values if you changed `POSTGRES_USER` / `POSTGRES_DB` in `.env`. No password is needed here: the command runs *inside* the database container and connects over its local socket. The `db` service publishes no host port, which is why this goes through `docker compose exec` rather than a `psql -h localhost`.

**3. Archive both together, and lock it down.**

```bash
tar -czf "postern-backup-$(date -u +%Y%m%dT%H%M%SZ).tar.gz" -C ./backup-staging .
chmod 600 postern-backup-*.tar.gz
rm -rf ./backup-staging
```

Inside the archive:

```
master.key    # 32 raw bytes  (absent under self-managed custody — the value lives in your .env)
pci.dump      # pg_dump -Fc
```

> **Scheduling and off-box storage are yours to arrange.** The gateway ships no scheduler and no remote target. A backup that only exists on the machine you are protecting is not a backup — copy it somewhere else, and remember it is a plaintext-equivalent secret in transit and at rest.

---

### Restore

The order matters: **the key must be in the volume before the gateway's first boot**, because boot opens the vault.

**1. Put the configuration in place.** On the target machine, in an empty directory, place `docker-compose.yml` and a `.env` carrying at minimum `POSTGRES_PASSWORD` (compose refuses to start without it) plus any other variables you had set. Do not start the stack yet.

**2. Unpack the archive** somewhere private:

```bash
mkdir -p ./restore && chmod 700 ./restore
tar -xzf postern-backup-<stamp>.tar.gz -C ./restore
wc -c < ./restore/master.key                # 32
shasum -a 256 ./restore/master.key          # must equal what you recorded at backup time
```

**3. Bring up Postgres only, and create the app container without starting it.** Creating the container is what materialises the `pci_master_key` volume, so there is somewhere to put the key.

```bash
docker compose up -d db          # wait until `docker compose ps` reports it healthy
docker compose create app        # creates the container and its volumes; does NOT start it
```

**4. Seed the key into the volume.** Resolve the real volume name first — Docker prefixes it with your project name:

```bash
KEYVOL=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/.pci"}}{{.Name}}{{end}}{{end}}' \
  "$(docker compose ps -aq app)")
echo "$KEYVOL"   # e.g. <yourdirectory>_pci_master_key

docker run --rm -i -v "$KEYVOL":/k alpine \
  sh -c 'cat > /k/master.key && chmod 600 /k/master.key && chown 1000:1000 /k/master.key' \
  < ./restore/master.key
```

`1000:1000` is the `node` user the image runs as — the gateway cannot read a key it does not own. Piping the key through stdin keeps it off any host bind-mount.

*Self-managed custody:* skip this step entirely. Make sure `PCI_MASTER_KEY` (and `PCI_MASTER_KEY_ID` if you used one) are set in `.env`, and go to step 5.

**5. Restore the database.** On a genuinely fresh machine the database is already empty and the `pg_restore` line alone is enough. Restoring **over an existing** gateway means dropping first, so the dump lands on an empty schema:

```bash
docker compose exec -T db dropdb   -U pci --if-exists pci </dev/null
docker compose exec -T db createdb -U pci pci </dev/null
docker compose exec -T db pg_restore -U pci -d pci --no-owner < ./restore/pci.dump
```

> **The stdin trap.** `docker compose exec -T` reads standard input, so a command that does not need stdin will happily swallow the rest of a script you piped in — silently truncating everything after it. Give every such command an explicit `</dev/null`, exactly as above, and run multi-step restores from a saved script file rather than a heredoc.

**6. Start the gateway.**

```bash
docker compose up -d app
```

The schema migrations run inside boot and will see an already-current schema, so they are a no-op.

**7. Clean up.** `rm -rf ./restore` once you have verified. Keep the archive.

---

### Verify — do not trust a clean boot

A healthy `/healthz` proves the database is reachable, not that the key matches the vault. Force a real secret open:

```bash
docker compose logs app | grep -iE 'SecretAuth|MasterKey'   # must be empty
curl -fsS http://localhost:8787/healthz                     # {"status":"ok"}
```

Then open the Console at <http://localhost:8787>, pick a connection, and **sync it now** — a sync opens that connection's sealed credential, which is the only end-to-end proof that the key and the dump belong together. Every connection returning to `ok` is the real green light.

A `SecretAuthError` or `MasterKeyError` — or a gateway that refuses to boot naming a `key_id` it cannot open — means **the key and the dump are from different points in time**. Re-capture the key from the source's running container and restore again. If the source machine is gone and the key is gone with it, the data is not recoverable; that is why the two travel together.

An agent that follows changes with `get_changes` is told after a restore that its position is not one this store gave (`status: reset`). It reads the current state again and goes on from the new position. This is expected (ADR 0042).

---

### Consistency — the rule that makes an archive restorable

An archive only restores if the key and the dump describe the **same vault state**. A [master-key rotation](key-rotation.md) re-seals every row under a new key and changes `secrets.key_id`, so the two can drift apart in exactly one way:

- **Never rotate between capturing the key and taking the dump.** Do the two steps back to back, as written above.
- **Always take a fresh backup immediately before rotating.** After a rotation the older dump is sealed under the *old* key: restoring it needs that old key, and restoring the *new* key against an old dump fails closed.
- **For a fully consistent snapshot, quiesce the gateway** — `docker compose stop app`, leaving `db` up for the dump. Nothing can then be re-sealed or refreshed underneath you. Rotation is an offline operation for the same reason.
- **Restore a key and a dump only from the same archive.** Mixing them across archives is the one mistake this whole document exists to prevent.

The decision behind this shape is [ADR 0011](../specs/decisions/0011-backup-and-key-rotation.md); the fail-closed boot that now catches a mismatch loudly is [ADR 0033](../specs/decisions/0033-vault-key-fail-closed-boot.md).
