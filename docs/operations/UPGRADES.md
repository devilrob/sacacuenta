# Upgrades (restart, image upgrade and the supported rollback)

Contracts: ARC-DOCKER-4 (`docker rm` + `docker run` of the same or a newer compatible image on the same `/data` volume preserves all data), ARC-DB-2 (schema changes are forward-only numbered SQL files in `migrations/`, applied once at startup, recorded in `schema_migrations`; a checksum mismatch refuses to start), ARC-DB-3 (an accepted migration is never edited), ARC-DB-6 (backups are online and verified; see [BACKUP_RESTORE.md](BACKUP_RESTORE.md)), ARC-DOCKER-7 (an upgrade names explicit immutable versions, never `latest`).

Terms: **N** is the image currently running (for example `sacacuenta:1.0.0`); **N+1** is the newer image (`sacacuenta:1.1.0`). Both run on the same named volume mounted at `/data`. The whole state of the application is one SQLite database there. There is one application container per volume.

## From 1.0.2 to 1.1.0

Rehearsed on 2026-12-30 with the published 1.0.2 image: `node tests/release/upgrade.mjs ghcr.io/devilrob/sacacuenta:1.0.2 <image of 1.1.0>`. Going back to 1.0.2 and upgrading again are part of it.

**Decide before you upgrade, if you use the administration:**

| Your installation | Add |
|---|---|
| The Internet reaches it | `ADMIN_TOTP_SECRET_FILE`, with the secret of [ADMINISTRATION.md](ADMINISTRATION.md) |
| Private network | `ADMIN_ACCESS=private`. The second step is optional |

Without either, the site works and nobody can sign in to `/admin`. You can add it later and start again. Every other setting of 1.0.2 is valid and means the same.

**With `RATE_PROVIDER=eltoque`:** 1.1.0 uses version 2 of elTOQUE's API, and version 1 no more. elTOQUE does not publish MLC, so MLC needs a manual rate.

**What changes in the data by itself:**

- Ten migrations, 0011 to 0020. They add tables and columns, and keep what every earlier column had.
- The origin of the rate of each earlier purchase is told as "Tasa registrada en la compra", because 1.0.2 did not verify it.
- Every start closes the administrator's sessions. If one was open, the log gets one entry, `sessions_close_all`. This is expected in the comparison of [RUNBOOK.md](RUNBOOK.md), section 5.4.

`/` is now the calculator, and the rates are at `/rates`.

## Rehearsal

`scripts/upgrade-check.sh` rehearses the entire procedure below with real Docker, on a throw-away volume, and removes everything it created:

```sh
bash scripts/upgrade-check.sh <oldTag> <newTag>      # exit 0 = every assertion passed
bash scripts/upgrade-check.sh sacacuenta:1.0.0 sacacuenta:1.1.0
```

- `<newTag>` must already exist as a local image (build it with `scripts/release-build.sh`, see [RELEASING.md](RELEASING.md)). The script never builds, pushes or modifies it.
- `<oldTag>` is the previous release. If that local image does not exist the script builds a **labeled baseline** under that name from the committed tree with the newest migration file left out (`org.sacacuenta.upgrade-check.baseline=true`), so a pair with a schema change always exists; it removes that baseline at the end. An image that already existed is never removed.
- Both tags must carry an explicit tag or digest; `:latest` or no tag is refused (exit 2). If N and N+1 ship the same migrations there is nothing to prove and the script refuses (exit 1).
- It uses fake, non-secret values (`COOKIE_SECRET`, `RATE_PROVIDER=manual`) and never touches your volumes: every object it creates is named `sacacuenta-p10t04-<timestamp>-<pid>-<random>-…`.

The same rehearsal is a test: `SACACUENTA_UPGRADE_NEW_IMAGE=<local N+1 image> node node_modules/vitest/vitest.mjs run tests/ops/upgrade.test.ts` (the Docker part is skipped when the variable is not set; the migration, backup and restore rules are always tested without Docker).

Run it before every real upgrade with the two real tags: it proves that this pair of images upgrades, refuses the downgrade and rolls back. It does not replace the steps below on your real data.

## Preparation

1. Decide N (what runs now) and N+1 (an immutable release version, ARC-DOCKER-7). Read the `CHANGELOG.md` section of N+1 for new migrations (`migrations/NNNN_*.sql` that N lacks).
2. Make sure N+1 is available locally (`docker image inspect sacacuenta:<N+1>`).
3. Make sure a writable backup volume exists and is owned by UID/GID 10001 (see "Where to put backups" in BACKUP_RESTORE.md) and that you have the `scripts/` directory of the release you are using.
4. Run the rehearsal (above). Do not continue if it fails.

## Mandatory backup

**The pre-upgrade backup is not optional.** Forward-only migrations cannot be undone in place (see "Why a direct downgrade is refused"), so the backup is the only way back.

Use `scripts/backup.sh`:

```sh
docker exec <container-N> sh /ops/backup.sh --backup-dir /backups
```

(`scripts/` mounted read-only at `/ops` and a backup volume at `/backups`, exactly as in BACKUP_RESTORE.md.) The command prints `backup: <path>`, `bytes: <n>` and `integrity_check: ok`. **Do not start the upgrade unless it printed `integrity_check: ok`.** Note the file name `sacacuenta-<timestamp>.sqlite`: it is the rollback point. Never copy `sacacuenta.sqlite` from a running container instead (a raw copy of a WAL database is torn, ARC-DB-6).

## Upgrade

1. Stop and remove the old container, **keeping the volume**: `docker stop <container-N> && docker rm <container-N>`.
2. Start N+1 on the same volume with the same environment (same `COOKIE_SECRET`, otherwise the persistent cookies of existing visitors are not recognised):

   ```sh
   docker run -d --name <container-N+1> --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
     -e COOKIE_SECRET -e <your other variables> -v <data-volume>:/data sacacuenta:<N+1>
   ```

3. N+1 applies the missing migrations itself, in a transaction, **before it answers any request**. If a migration fails it is rolled back and the process exits non-zero: treat that as an aborted upgrade (see "Success or abort").

## Verify

All of these must hold before the upgrade is declared successful:

- `curl -fsS http://<host>:<port>/ready` answers HTTP 200 and `"migrations":true`.
- The data are intact: compare them with what you recorded before, as in RUNBOOK.md, section 5.4. That section also lists what a new version changes on purpose. In 1.1.0 every start closes the administrator's sessions and, if one was open, adds one entry to the log.
- A visitor cookie created under N is still recognised under N+1: the application resolves the existing `sc_session` cookie to the same stored anonymous user and does **not** issue a new one (the rehearsal checks this against the real endpoint).
- `schema_migrations` lists every migration of N+1 once, and the rows N had already recorded are unchanged.
- Restarting N+1 (`docker restart <container-N+1>`) applies nothing again and changes no row, except the administrator's sessions and log, as above.

## Migrations

- Migrations are numbered SQL files, applied in order, once, and recorded in `schema_migrations(id, name, checksum, applied_at)` (ARC-DB-2). The checksum is the SHA-256 of the file bytes.
- A start applies only the migrations not yet recorded. A restart finds them recorded and applies nothing; the earlier rows, including `applied_at`, are never rewritten.
- An applied migration is never edited (ARC-DB-3): the application refuses to start (`CHECKSUM_MISMATCH`) when a recorded migration's file changed. Corrections are new migrations.
- The migrations shipped by N must be an unchanged prefix of those shipped by N+1 (the rehearsal checks it).
- Migrations are **forward-only**: there are no down-migrations.

## Why a direct downgrade is refused

After N+1 started, `schema_migrations` records migrations that N does not ship. If you start N on that database, N finds a recorded migration that is not in its set and refuses to start, writing a line such as:

```
schema_migrations records 0010_daily_counters.sql, which is not in the migration set
```

and exits non-zero without changing the database (`UNKNOWN_APPLIED`; the rehearsal asserts the exit status, this message and that the data are unchanged). This is intentional. The migrated schema may not be compatible with the code of N, and making the database "look old" (deleting rows from `schema_migrations`, or editing files) would leave N running against a schema it does not understand and could corrupt data. Never do that. If N refuses to start on a migrated database, stop it: nothing was damaged.

## Rollback

The rollback is not running the old image against the migrated database. With forward-only migrations the supported rollback is:

1. **Before the upgrade**: take the mandatory backup (above).
2. Run N+1. If you must go back:
3. Stop and remove the N+1 container (keep the volume): `docker stop <container-N+1> && docker rm <container-N+1>`.
4. Restore the pre-upgrade backup with `scripts/restore.sh` **using image N** (so the backup is checked against N's own migration files), with the scripts mounted read-only:

   ```sh
   docker run --rm --entrypoint sh --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
     -v <data-volume>:/data -v <backup-volume>:/backups:ro -v "$PWD/scripts":/ops:ro sacacuenta:<N> \
     /ops/restore.sh /backups/sacacuenta-<timestamp>.sqlite
   ```

   `restore.sh` verifies the backup (SQLite integrity, SacaCuenta schema compatible with N) before it touches anything, swaps it in atomically and keeps the migrated database aside as `sacacuenta.sqlite.pre-restore-<timestamp>` for analysis (delete it yourself once the rollback is confirmed).
5. Start N on the volume with the same environment. Verify as above: `/ready` 200, the data and `schema_migrations` are those of the backup, existing cookies are recognised.

Everything written between the backup and the rollback (new visitors, new data) is **not** in the backup and is lost; the kept `.pre-restore-*` file still contains it. A later upgrade to N+1 (or a fixed N+2) works again: N applies nothing, then the newer image applies the missing migrations once.

## Success or abort

**Declare the upgrade successful** only when every item of "Verify" holds. Keep the pre-upgrade backup until you are satisfied; the recommended retention is in BACKUP_RESTORE.md.

**Abort and roll back** when any of these happens: the backup did not print `integrity_check: ok` (do not even start the upgrade); N+1 exits during start (a migration failed and was rolled back, or the configuration is invalid); `/ready` does not become 200 with `"migrations":true`; the data or the cookie checks fail. Use the Rollback procedure. Do not try to repair the migrated database by hand and do not start N against it.
