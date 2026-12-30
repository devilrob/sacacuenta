# Backup and restore

Contracts: ARC-DB-6 (online SQLite backup, never a raw copy of a live WAL database), ARC-DB-1 (WAL, `synchronous=FULL`), ARC-DOCKER-4 (`/data` persistence), `node:sqlite` (whose `backup()` is the online-backup mechanism).

The whole application state is ONE SQLite database: `${DATA_DIR}/sacacuenta.sqlite` (`/data/sacacuenta.sqlite` in the image). It runs in WAL mode, so a running application keeps recent commits in `sacacuenta.sqlite-wal`. Measured on a live container after a few writes: the main file was 4 096 bytes and the `-wal` 506 792 bytes. **Copying `sacacuenta.sqlite` (with `cp`, `tar`, `rsync`, a volume snapshot of a running container, ...) gives an empty or torn database. Do not do it.** Use the two scripts below.

| Script | What it does |
|--------|--------------|
| `scripts/backup.sh` | online-consistent backup of the running database, verified with `PRAGMA integrity_check` |
| `scripts/restore.sh` | verified restore into a data directory; refuses corrupt backups and refuses to run while the app is up |

Both are POSIX `sh` (the production image has `/bin/sh` and `node`, but no `bash` and no `sqlite3` CLI) and need Node >= 24 (`node:sqlite`). Run them **inside the container**, with the scripts mounted read-only; nothing is installed in the image and the image is not changed.

## Backup

```sh
# the application keeps running; scripts mounted at /ops, a writable backup volume at /backups
docker exec <container> sh /ops/backup.sh --backup-dir /backups
```

Interface: `backup.sh [--data-dir DIR] [--backup-dir DIR]`. `--data-dir` defaults to `$DATA_DIR`, else `/data`; `--backup-dir` defaults to `<data-dir>/backups`. Only the last component of the backup directory is created (mode 0700); its parent must already exist, so a missing mount is an error instead of a silent write to the container filesystem. stdout: `backup: <path>`, `bytes: <n>`, `integrity_check: ok`. Exit status 0 = written and verified, 1 = failed (nothing published), 2 = usage.

Each run also leaves its result in `<data-dir>/backup-status.json` (mode 0644): the date and size of the last verified backup and the date of the last failure. It has no path and no data. The administration panel reads only that file: it never sees the backups, and needs no access to Docker or to the host. If it cannot be written, the backup is still good, the exit status is still 0 and a line on stderr says so. A run that ends before opening the data directory, or a scheduler that never starts it, leaves nothing: that is what the warning after 48 hours is for.

How it is consistent while the app writes: the script opens the database **read-only** and calls the SQLite online-backup API once, in a single step. In WAL mode that read sees one snapshot (the main file plus the committed WAL frames at that instant), so writers are never blocked and the result is exactly one point in time. The backup is then switched to `journal_mode=DELETE` (one self-contained file, no `-wal`/`-shm`), checked with `PRAGMA integrity_check`, and only if that returns exactly `ok` is it published, by an atomic no-overwrite `link`, under:

```
sacacuenta-<UTC timestamp, millisecond>.sqlite        e.g. sacacuenta-20261006T160529408Z.sqlite
```

Names sort chronologically and are never reused: a collision fails instead of overwriting. Files are mode 0600. A failed run removes its hidden `.partial` file.

### Where to put backups

- The default `<data-dir>/backups` lives on the same volume as the database. It protects against mistakes and corruption but **not** against losing the volume. Production should write to a **separate mounted path** (another volume, a bind mount, a network mount).
- The runtime user is UID/GID **10001**. The backup directory must be writable by it, for example once per volume: `docker run --rm -u 0 --entrypoint sh -v <backup-volume>:/backups <image> -c 'chown 10001:10001 /backups && chmod 700 /backups'`.
- Copying the finished `sacacuenta-*.sqlite` files elsewhere (off-site) is fine, they are ordinary closed files. Automating that is out of scope.

### What a backup contains (and what it does not)

A backup is a full copy of the application database: anonymous users and sessions (session tokens are stored only as hashes, ARC-ID-12), products, rate history, ads and admin audit/session records. It contains **no configuration**: `COOKIE_SECRET`, the admin credentials and the secret of their second step, the elTOQUE token, any `.env` content and any other environment variable live outside the database and are never read or written by these scripts. Treat backups as sensitive application data anyway (owner-only permissions, restricted storage). Encryption of backups and key management are the operator's responsibility and are not provided here.

## Restore

**The application must be stopped first.** The restore script cannot stop or start containers (orchestration is out of scope) but it enforces the precondition: it takes the database's exclusive lock, and while any other connection (the running app) holds it, it refuses with exit status 3 and changes nothing.

```sh
docker stop <container>                      # 1. stop the app
docker run --rm --entrypoint sh \
  -v <data-volume>:/data -v <backup-volume>:/backups:ro -v "$PWD/scripts":/ops:ro <image> \
  /ops/restore.sh /backups/sacacuenta-<timestamp>.sqlite      # 2-4. verify, swap, verify again
docker start <container>                     # 5. start the app
curl -fsS http://<host>:<port>/ready         # 6. expect HTTP 200 {"status":"ready",...}
```

For a brand-new empty volume (disaster recovery) the same `restore.sh` command is used; Docker gives a new named volume the image's `/data` ownership (UID 10001).

Interface: `restore.sh [--data-dir DIR] BACKUP_FILE` (`--data-dir` defaults to `$DATA_DIR`, else `/data`, and must exist; use `--` before a file name that starts with `-`). The script writes **only** inside the data directory. Exit status: 0 restored and verified, 1 refused or failed, 2 usage, 3 database in use.

What it does, in order (the active database is not touched before step 3 has passed):

1. validates the backup file: regular file, large enough, SQLite header; refuses the active database itself as the source;
2. refuses while the target is in use (stop the app);
3. copies the **backup** (never a live database) into a hidden staging file in the data directory and verifies the staging file: `PRAGMA integrity_check` must return exactly `ok` and the file must carry the application schema (`schema_migrations` with at least one migration). A corrupt, truncated, empty, non-SQLite or foreign backup stops here with exit status 1 and nothing changes (no staging file is left);
4. moves any stale `-wal`/`-shm` of the old database aside, keeps the old database as `sacacuenta.sqlite.pre-restore-<UTC timestamp>` (a hard link, so there is no moment without a database) and replaces the target with one atomic `rename`; ownership follows the data directory when run as root, the mode follows the replaced database (0600 for a new one);
5. runs `PRAGMA integrity_check` on the restored database (a check separate from the backup's) and puts the previous database back if it is not `ok`.

The `.pre-restore-*` files are the rollback: delete them yourself once the restored service is confirmed healthy (they are full copies of the old data). The restored file is in `journal_mode=DELETE`; the application switches it back to WAL when it opens it (ARC-DB-1), with no manual step.

### Corruption handling

- If `backup.sh` reports a failed integrity check, nothing is published: investigate the source database (disk, volume) and take another backup; do not use a partial file.
- If `restore.sh` refuses a backup, nothing changed: try the next older backup. Never "fix" a backup by editing it.
- If the active database itself is corrupt, stop the app, restore the newest backup that passes; the corrupt database is kept as `.pre-restore-*` for analysis.

## Cadence, retention and rehearsal (recommendations; no scheduler is shipped)

- **Cadence:** at least one backup per day, plus one immediately before every upgrade, migration or restore, and before any manual change to the data volume. The operator's tolerable data-loss window decides whether more frequent backups are needed; a backup is cheap and does not block the app.
- **Scheduling:** run `docker exec ... backup.sh` from whatever scheduler the host already has. This task adds no cron, systemd unit, CI schedule or cloud job.
- **Retention (guidance):** keep the last 7 daily backups, 4 weekly and 3 monthly ones, and the pre-upgrade backup of the current and previous release. Pruning is manual or by the host scheduler, for example `find /backups -name 'sacacuenta-*.sqlite' -mtime +7 -delete` for the daily tier; the scripts never delete a backup.
- **Rehearsal:** restore is only trusted when practised. At least once per quarter, and after any change to these scripts or the image, restore the newest backup into a **new empty volume**, start a throwaway container on it, and check `/ready` and the data (see Evidence). Never rehearse against the production volume.
- **Disk space:** a backup is about the size of the database after its WAL is merged; the restore needs room for one staging copy plus the kept `.pre-restore-*` copy inside the data volume.

## Evidence (reproducible; all data synthetic)

Node 24.21.0 (the pinned image `node:24.21.0-bookworm-slim@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6`):

```sh
# unit/integration evidence: WAL + concurrent writer, restore into a fresh directory, corrupt-backup refusals
docker run --rm --init -v "$PWD":/app -w /app node@sha256:0e0ff40c39bc087845bfb27465a0df4ea419520094bc35842ff83dd8cbe6f9b6 \
  node node_modules/vitest/vitest.mjs run tests/ops/backup.test.ts

# Docker rehearsal: backup -> destroy the data volume -> restore -> data intact (needs docker and a Node 24 on the host)
docker build -t sacacuenta-p10t03-eval:work .
SACACUENTA_BACKUP_DOCKER_IMAGE=sacacuenta-p10t03-eval:work node node_modules/vitest/vitest.mjs run tests/ops/backup.test.ts -t "Docker rehearsal"
```

`tests/ops/backup.test.ts` (ARC-DB-6) proves:

- **WAL + concurrent writes:** the source database reports `journal_mode=wal`; a separate process commits hash-chained rows (each row's hash covers the previous one, and a single counter row is updated in the same transaction) while three backups are taken. Each backup must be ONE coherent snapshot: row count = highest row number = counter, every stored hash equals the recomputed chain, and `rows committed when the backup started <= N <= rows committed at the end`. A raw copy of the live file fails these checks (the test suite was run against a deliberately mutated script that copies the file: 3 tests failed). Synchronisation is explicit (the writer reports commits; the test waits with a deadline), not timing-based.
- **Integrity:** every backup passes `PRAGMA integrity_check` = `ok` in the script and again independently in the test; the restored database is checked separately.
- **Data intact** means: for every application table, the row count and the SHA-256 of all rows in primary-key order are identical between the source and the restored database (the tables not touched by the writer), the writer's ledger is a valid prefix of its chain, and `integrity_check` is `ok`. No wall-clock value is compared except those stored in the rows themselves, which are identical by construction.
- **Restore refusals:** a database with bytes overwritten, a truncated one, a non-SQLite file, an empty file, and a healthy SQLite file that is not a SacaCuenta database are all refused with exit status 1; the active database (byte-for-byte), the directory listing and the backup file are unchanged; no row data or environment value appears in the output. The restore also refuses while the database is held open (status 3), recovers over a database left with a stale `-wal` by a killed process, and rejects its own database as the source.
- **Docker rehearsal:** a real container (`--read-only`, `--cap-drop ALL`, `no-new-privileges`) runs the app; synthetic rows are written; `backup.sh` runs inside it as UID 10001 into a separate backup volume; a restore against the volume of the still-running app is refused (status 3); the container and its data volume are destroyed; `restore.sh` restores into a NEW empty volume; the app starts on it with `/ready` = 200 (`config`, `dataDir`, `database`, `migrations` all true), the files are owned by 10001:10001, WAL is back on and every table's count and hash equal the pre-backup values.

## Not covered

Off-site storage and its automation, backup encryption and key management (operator responsibility), a built-in scheduler, upgrade/restart and migration-rollback rules, reverse proxy/TLS and security headers, registry publishing and deployment.
