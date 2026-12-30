# Deployment runbook and rollback rehearsal

Operator procedure for deploying, upgrading and rolling back SacaCuenta with the repository's `compose.yaml`. It assumes no knowledge of
the code. Every command below is meant to be run literally, in order, from a checkout of the repository at the release being deployed.
Contracts: ARC-DOCKER-1…9 (one container, one `/data` volume, immutable image tags), ARC-DB-2/3/6 (forward-only migrations, online backup),
ARC-ID-9 (session identity versus `COOKIE_SECRET`), ARC-ADS-1/2 (ads default OFF).

What this runbook does **not** do: provision hosts, DNS, TLS certificates or a reverse proxy ([PROXY_TLS.md](PROXY_TLS.md) owns those), publish
or pull images from a registry, create git tags ([RELEASING.md](RELEASING.md)), schedule backups (it recommends a schedule), or deploy anything by
itself. The only Docker objects the rehearsal script creates are throw-away ones, named with a unique prefix.

Related documents (one fact, one home): [RELEASING.md](RELEASING.md) (building `sacacuenta:<VERSION>`), [IMAGE.md](IMAGE.md) (image hardening and
`verify-image.sh`), [BACKUP_RESTORE.md](BACKUP_RESTORE.md) (`backup.sh` / `restore.sh` in depth), [UPGRADES.md](UPGRADES.md) (migrations and why a
direct downgrade is refused), [PROXY_TLS.md](PROXY_TLS.md) (ingress, `TRUST_PROXY`), [MONITORING.md](MONITORING.md) (probes, logs, alerts),
[DATA_VOLUME.md](DATA_VOLUME.md) (the `/data` contract).

## 0. Conventions used in every command

Run all commands in `bash`, from the repository root of the release you are deploying (`compose.yaml` and `scripts/` must be those of that release).

```bash
# Immutable image version: the SemVer in the VERSION file, a tag that is NEVER rebuilt or moved. There is no default and never `latest`:
# compose.yaml refuses to run while it is unset. Export it explicitly in every shell, for every command.
export SACACUENTA_VERSION=1.2.3                 # example only: use the version you are deploying

SC_PROJECT=sacacuenta                           # compose project; the data volume is then ${SC_PROJECT}_sacacuenta-data
SC_ENV=/etc/sacacuenta/sacacuenta.env           # secrets and configuration (section 1.4); never in the repository
SC_OVERRIDE=/etc/sacacuenta/compose.override.yaml   # production wiring that compose.yaml does not carry (section 1.5)
SC_DATA_VOLUME="${SC_PROJECT}_sacacuenta-data"
SC_BACKUP_VOLUME="${SC_PROJECT}_sacacuenta-backups"   # derived from the deployment, never shared; an existing volume is only ever selected explicitly (section 5.6)
SC_DEPLOYMENT_LABEL=org.sacacuenta.deployment   # ownership label of a backup volume created by sc_backup_create
SC_MARKER=.sacacuenta-deployment               # ownership marker file at the root of a backup volume (also how an adopted volume is marked)
SC_WORK=$(mktemp -d)                            # scratch for fingerprints, outside the repository
SC_HARD=(--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges)   # the hardening of every one-off container

# compose always with the same project, environment file and override:
sc() { docker compose -p "$SC_PROJECT" --env-file "$SC_ENV" -f compose.yaml -f "$SC_OVERRIDE" "$@"; }
# the application's container id (empty when it does not exist):
sc_cid() { sc ps -q app | head -n 1; }
# GET <path> on the running application from inside its container (no host port is needed):
sc_get() { docker exec "$(sc_cid)" node -e 'fetch("http://127.0.0.1:3000"+process.argv[1],{signal:AbortSignal.timeout(4000)}).then(async r=>{process.stdout.write(r.status+"\n"+await r.text()+"\n")},e=>{console.error(String(e));process.exit(1)})' "$1"; }
# run an ops script (backup.sh / restore.sh) or a command in a one-off hardened container of an image:  sc_ops <version> <backup mount: ro|rw> <entrypoint> <args...>
# It runs sc_backup_guard first and refuses (non-zero, nothing mounted) when the backup volume is not provably this deployment's.
sc_ops() { local v=$1 m=$2 e=$3; shift 3; sc_backup_guard >/dev/null || return 1; docker run --rm "${SC_HARD[@]}" --entrypoint "$e" -v "$SC_DATA_VOLUME:/data" -v "$SC_BACKUP_VOLUME:/backups:$m" -v "$PWD/scripts":/ops:ro "sacacuenta:$v" "$@"; }

# ---- backup-volume ownership: a volume NAME is never proof of ownership ---------------------------------------------
# Evidence = the marker file $SC_MARKER at the root of the volume (required) and, when present, the label $SC_DEPLOYMENT_LABEL (must agree).
SC_MARKER_READ_JS='const fs=require("fs");const f="/backups/.sacacuenta-deployment";let st;try{st=fs.lstatSync(f)}catch(e){console.log(e.code==="ENOENT"?"ABSENT":"UNREADABLE");process.exit(0)}
if(!st.isFile()||st.size>128){console.log("INVALID");process.exit(0)}let t;try{t=fs.readFileSync(f,"utf8")}catch(e){console.log("UNREADABLE");process.exit(0)}
console.log(/^[a-z0-9][a-z0-9_-]{0,62}\n?$/.test(t)?"VALUE:"+t.replace("\n",""):"INVALID")'
SC_MARKER_WRITE_JS='require("fs").writeFileSync("/backups/.sacacuenta-deployment",process.argv[1]+"\n",{flag:"wx",mode:0o600});console.log("marker written")'   # wx: never overwrites
SC_LIST_JS='console.log(require("fs").readdirSync("/backups").join("\n"))'
# sets SC_EV_LABEL (empty when absent) and SC_EV_MARKER (ABSENT, UNREADABLE, INVALID or VALUE:<deployment>) for volume $1; fails when the volume does not exist
sc_backup_evidence() {
  docker volume inspect "$1" >/dev/null 2>&1 || return 1
  SC_EV_LABEL=$(docker volume inspect --format "{{index .Labels \"$SC_DEPLOYMENT_LABEL\"}}" "$1")
  if [ "$SC_EV_LABEL" = '<no value>' ]; then SC_EV_LABEL=; fi
  SC_EV_MARKER=$(docker run --rm "${SC_HARD[@]}" --entrypoint node -v "$1:/backups:ro" "sacacuenta:$SACACUENTA_VERSION" -e "$SC_MARKER_READ_JS") || SC_EV_MARKER=UNREADABLE
}
# Run before EVERY backup, restore, listing or ownership/permission change. Returns 0 only when volume ${1:-$SC_BACKUP_VOLUME} carries the marker of THIS deployment
# and no conflicting label. Refuses (1): volume missing, marker missing / unreadable / malformed / naming another deployment, label naming another deployment.
sc_backup_guard() {
  local v=${1:-$SC_BACKUP_VOLUME}
  sc_backup_evidence "$v" || { echo "sc_backup_guard: REFUSED: the backup volume $v does not exist" >&2; return 1; }
  case $SC_EV_MARKER in
    VALUE:"$SC_PROJECT") ;;
    VALUE:*) echo "sc_backup_guard: REFUSED: $v is marked for deployment ${SC_EV_MARKER#VALUE:}, not $SC_PROJECT" >&2; return 1 ;;
    ABSENT) echo "sc_backup_guard: REFUSED: $v has no ownership marker; its name is not proof (new volume: sc_backup_create; an existing volume of this deployment: section 5.6)" >&2; return 1 ;;
    *) echo "sc_backup_guard: REFUSED: the ownership marker of $v is unreadable or malformed (ambiguous evidence)" >&2; return 1 ;;
  esac
  if [ -n "$SC_EV_LABEL" ] && [ "$SC_EV_LABEL" != "$SC_PROJECT" ]; then
    echo "sc_backup_guard: REFUSED: $v is labeled for deployment $SC_EV_LABEL, not $SC_PROJECT (conflicting evidence)" >&2; return 1
  fi
  echo "sc_backup_guard: ok: $v belongs to deployment $SC_PROJECT (marker ok, label ${SC_EV_LABEL:-absent})"
}
# Creates the backup volume of this deployment. Refuses when a volume of that name exists (it is never reused, chowned or chmoded here). chown/chmod and the marker are applied
# only to the volume created by this call after its label and emptiness were verified; ends with sc_backup_guard.
sc_backup_create() {
  local v=$SC_BACKUP_VOLUME img="sacacuenta:$SACACUENTA_VERSION"
  if docker volume inspect "$v" >/dev/null 2>&1; then
    echo "sc_backup_create: REFUSED: the volume $v already exists; nothing was changed (check it with sc_backup_guard, or adopt it explicitly: section 5.6)" >&2; return 1
  fi
  docker volume create --label "$SC_DEPLOYMENT_LABEL=$SC_PROJECT" "$v" >/dev/null || return 1
  sc_backup_evidence "$v" || return 1
  if [ "$SC_EV_LABEL" != "$SC_PROJECT" ] || [ "$SC_EV_MARKER" != ABSENT ] \
     || [ -n "$(docker run --rm "${SC_HARD[@]}" --entrypoint node -v "$v:/backups:ro" "$img" -e "$SC_LIST_JS")" ]; then
    echo "sc_backup_create: REFUSED: $v is not a fresh, empty volume labeled for $SC_PROJECT (it was created concurrently or pre-existed); nothing was changed on it" >&2; return 1
  fi
  docker run --rm -u 0 --entrypoint sh -v "$v:/backups" "$img" -c 'chown 10001:10001 /backups && chmod 700 /backups' || return 1
  docker run --rm "${SC_HARD[@]}" --entrypoint node -v "$v:/backups" "$img" -e "$SC_MARKER_WRITE_JS" "$SC_PROJECT" >/dev/null || return 1
  sc_backup_guard "$v"
}
# Opt-in adoption of an EXISTING backup volume of this deployment (section 5.6). Both the deployment and the volume must be named explicitly and must equal SC_PROJECT and
# SC_BACKUP_VOLUME. Writes only the marker (never owner, mode or content), never over an existing marker, and only after the checks below; ends with sc_backup_guard.
sc_backup_adopt() { # sc_backup_adopt <deployment> <volume> --confirm-exclusive-use
  local v=${2:-} img="sacacuenta:$SACACUENTA_VERSION" listing
  if [ "$#" -ne 3 ] || [ "$3" != --confirm-exclusive-use ]; then echo "usage: sc_backup_adopt <deployment> <volume> --confirm-exclusive-use" >&2; return 2; fi
  if [ "$1" != "$SC_PROJECT" ] || [ "$2" != "$SC_BACKUP_VOLUME" ]; then
    echo "sc_backup_adopt: REFUSED: the named deployment and volume must equal this shell's SC_PROJECT ($SC_PROJECT) and SC_BACKUP_VOLUME ($SC_BACKUP_VOLUME)" >&2; return 1
  fi
  sc_backup_evidence "$v" || { echo "sc_backup_adopt: REFUSED: the volume $v does not exist" >&2; return 1; }
  case $SC_EV_MARKER in
    VALUE:"$SC_PROJECT") echo "sc_backup_adopt: $v is already marked for $SC_PROJECT; nothing written"; sc_backup_guard "$v"; return ;;
    VALUE:*) echo "sc_backup_adopt: REFUSED: $v is marked for another deployment (${SC_EV_MARKER#VALUE:}); it is never overwritten" >&2; return 1 ;;
    ABSENT) ;;
    *) echo "sc_backup_adopt: REFUSED: the existing marker of $v is unreadable or malformed (ambiguous evidence); nothing was written" >&2; return 1 ;;
  esac
  if [ -n "$SC_EV_LABEL" ] && [ "$SC_EV_LABEL" != "$SC_PROJECT" ]; then
    echo "sc_backup_adopt: REFUSED: $v is labeled for deployment $SC_EV_LABEL (conflicting evidence); nothing was written" >&2; return 1
  fi
  listing=$(docker run --rm "${SC_HARD[@]}" --entrypoint node -v "$v:/backups:ro" "$img" -e "$SC_LIST_JS") \
    || { echo "sc_backup_adopt: REFUSED: $v cannot be read by the runtime user (UID 10001); permissions are never changed here" >&2; return 1; }
  if printf '%s\n' "$listing" | grep -qv -E '^(sacacuenta-[0-9]{8}T[0-9]{9}Z\.sqlite)?$'; then
    echo "sc_backup_adopt: REFUSED: $v holds entries that are not SacaCuenta backup files (ambiguous ownership); nothing was written" >&2; return 1
  fi
  docker run --rm "${SC_HARD[@]}" --entrypoint node -v "$v:/backups" "$img" -e "$SC_MARKER_WRITE_JS" "$SC_PROJECT" >/dev/null 2>&1 \
    || { echo "sc_backup_adopt: REFUSED: the marker could not be written (the volume is not writable by UID 10001, or a marker appeared concurrently); nothing was overwritten" >&2; return 1; }
  sc_backup_guard "$v"
}
# First deployment only: refuses when ANY container, volume or network of this project name, or the backup volume, already exists.
sc_assert_clean_project() {
  local found
  found=$( { docker ps -a --format 'container {{.Names}}' --filter "label=com.docker.compose.project=$SC_PROJECT"
             docker volume ls --format 'volume {{.Name}}' --filter "name=^${SC_PROJECT}_"
             docker volume ls --format 'volume {{.Name}}' --filter "name=^${SC_BACKUP_VOLUME}\$"
             docker network ls --format 'network {{.Name}}' --filter "name=^${SC_PROJECT}_"; } )
  if [ -n "$found" ]; then printf 'sc_assert_clean_project: REFUSED: these already exist for project %s (nothing was changed):\n%s\n' "$SC_PROJECT" "$found" >&2; return 1; fi
  echo "sc_assert_clean_project: ok: nothing of project $SC_PROJECT exists"
}
```

The guard is a **documented procedure, not an automatic control**: Docker does not enforce it. Every documented backup, restore, listing and fingerprint command below goes through `sc_ops`, which calls `sc_backup_guard`
first, and the steps that create or change a backup volume call `sc_backup_create` / `sc_backup_adopt`. Anything that bypasses these helpers — a hand-typed `docker run -v <volume>:/backups`, another tool, a different shell with a different
`SC_PROJECT` — is not checked (section 5.7). Guard, create and adopt read the marker through `sacacuenta:$SACACUENTA_VERSION`, which must exist locally.

Warning: `sc config` (without `-q`) prints the interpolated configuration **including `COOKIE_SECRET`**. Never paste, log or share its output; use `sc config -q`.

## 1. Prerequisites

### 1.1 Host and tooling

- Docker Engine and the Compose plugin: `docker version` and `docker compose version` must both work. This runbook was rehearsed with Docker 29.8.2 and
  Docker Compose 5.6.0; the override syntax `!reset` / `!override` needs a Compose that supports it (introduced in Compose v2.24; `sc config -q` fails otherwise).
- `bash`, `git`. The checkout is the release: `git rev-parse HEAD` must equal the `commit` that `/version` reports after deployment (section 2.5).
- A host user allowed to run Docker. No `root`-owned bind mounts are used; state lives in two named Docker volumes.
- The rehearsal ([section 8](#8-rollback-rehearsal)) additionally needs network access (pinned base image and `npm ci` for the images it builds), or two existing local images.

### 1.2 Images (immutable references)

The deployable unit is the local image `sacacuenta:<VERSION>`, built once from a clean `main` by `scripts/release-build.sh` (RELEASING.md) and never rebuilt, re-tagged
or replaced. A version that was released is final; a fix is a new version. Never use `:latest`, an unset version, or a build on the production host.

Record, for every image you deploy or may roll back to, its identity (the image ID is content-addressed and cannot change under a tag):

```bash
docker image inspect --format '{{.Id}}' "sacacuenta:$SACACUENTA_VERSION"                                   # the image ID: record it
docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "sacacuenta:$SACACUENTA_VERSION" | grep -E '^(APP_VERSION|BUILD_SHA|BUILD_TIME)='
```

Keep this record (version, image ID, commit) for the running version **and the previous one**: the previous image must still exist on the host to roll back. If images are
moved between hosts by `docker save` / `docker load` (an operator choice; nothing here pushes to a registry), compare the image ID on both sides.
Verify an image before its first use: `bash scripts/verify-image.sh "sacacuenta:$SACACUENTA_VERSION"` must exit 0 (IMAGE.md).

### 1.3 Persistent storage

| What | Where | Notes |
|---|---|---|
| Application state | named volume `${SC_PROJECT}_sacacuenta-data` mounted at `/data` | ONE SQLite database `sacacuenta.sqlite` (WAL mode). Owned by UID/GID 10001. Never copy the files of a running database. |
| Backups | named volume `${SC_PROJECT}_sacacuenta-backups` (one per deployment, never shared) mounted at `/backups` only by the ops one-off containers | Created by `sc_backup_create` with the label `org.sacacuenta.deployment=${SC_PROJECT}` and the marker file `.sacacuenta-deployment`; owned by UID/GID 10001, mode 0700. Every use is preceded by `sc_backup_guard`. Prefer a different disk or mount than the data volume (BACKUP_RESTORE.md). |
| Container filesystem | read-only; only `/tmp` (tmpfs) and `/data` are writable | `compose.yaml` sets `read_only: true`. |

Deleting a volume deletes the data. `docker compose down` keeps volumes; **`down -v` / `--volumes` deletes them: never run it on a real deployment.**

### 1.4 Configuration and secrets: names only, never values

Create `/etc/sacacuenta/sacacuenta.env` as root with mode 0600 (`install -d -m 0750 /etc/sacacuenta; install -m 0600 /dev/null /etc/sacacuenta/sacacuenta.env`), `KEY=value`
lines, outside the repository. Never commit it, paste it into tickets, or pass secrets on a command line.

| Variable | Required | Meaning |
|---|---|---|
| `COOKIE_SECRET` | yes | at least 32 bytes; generate with `openssl rand -base64 48`. Signs short-lived derived tokens only (section 7.7). |
| `RATE_PROVIDER` | yes | `manual` or `eltoque` (`mock` is refused in production). v1.0.0 supports both; which one a deployment uses is the operator's decision; `compose.yaml` fails without it. |
| `ELTOQUE_API_TOKEN_FILE` | for `RATE_PROVIDER=eltoque`, recommended | absolute path inside the container of a file that holds only the provider credential. Mount its directory read-only (section 1.5). It is read before each request, so it can be added or replaced without a restart. Until it exists the administration shows "Sin configurar" and manual rates work. |
| `ELTOQUE_SYNC_INTERVAL_SECONDS` | optional | time between two automatic synchronizations, 60 to 21600; default 600. Keep the default in production. |
| `ELTOQUE_SIMULATED` | never in production | `true` only for a demonstration whose `ELTOQUE_BASE_URL` is a simulated API: every page says that the server is a demonstration, also before the first rate. Refused with the real host (CFG-X9). |
| `ELTOQUE_API_TOKEN` | for `RATE_PROVIDER=eltoque`, instead of the file (setting both is refused, CFG-X8) | the provider credential; its value is never written to any repository, log or document. |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD_HASH` | optional, both or neither | the admin surface is disabled unless both are set. The hash is a scrypt PHC string containing `$`: in the env file wrap it in **single quotes** so Compose does not interpolate it. |
| `ADMIN_ACCESS` | required on a private installation without second step | `public` (also when unset) or `private`. With `public`, nobody can sign in to `/admin` without the second step. `private` says that the Internet does not reach this installation. See [ADMINISTRATION.md](ADMINISTRATION.md). |
| `ADMIN_TOTP_SECRET_FILE` or `ADMIN_TOTP_SECRET` | required with `public` when there is an administrator; never both (CFG-X10) | the secret of the second step, base32, at least 32 characters. The file is read when it is needed. Its value is never written to any repository, log or document. |
| `TRUST_PROXY` | set by the override (1.5) | `true` only behind the TLS-terminating nginx of PROXY_TLS.md (cookies are `Secure` only then). |

`compose.yaml` itself fixes `NODE_ENV=production`, `LOG_LEVEL=info` and **`ADS_ENABLED="false"`** (advertising OFF). Other variables of the registry
(see `.env.example`) keep their defaults unless you add them to the override.

### 1.5 Network and production wiring (`compose.yaml` stays unchanged)

`compose.yaml` publishes `3000:3000` on all host interfaces and passes only the variables it names. For production, put the following in
`/etc/sacacuenta/compose.override.yaml` (a file you own; no secret values, only references):

```yaml
services:
  app:
    ports: !override
      - "127.0.0.1:3000:3000"        # only the local reverse proxy reaches the application
    environment:
      TRUST_PROXY: "true"            # behind the nginx of PROXY_TLS.md only; use "false" for a direct or local run
      ADMIN_USERNAME: ${ADMIN_USERNAME:-}
      ADMIN_PASSWORD_HASH: ${ADMIN_PASSWORD_HASH:-}
      ADMIN_TOTP_SECRET_FILE: /run/sacacuenta/admin-totp.key    # remove it only with ADMIN_ACCESS: private
      # for RATE_PROVIDER=eltoque also:
      # ELTOQUE_API_TOKEN_FILE: /run/sacacuenta/eltoque.key
    # volumes:                       # needed by both files above: the DIRECTORY, not the file: a file mounted alone keeps its old content when it is replaced
    #   - /etc/sacacuenta/secrets:/run/sacacuenta:ro    # readable by the user of the container (uid 10001), not by other users
```

The application serves plain HTTP on port 3000 and never terminates TLS. Expose only the proxy to the Internet. Provisioning the proxy is outside this runbook.
Compose creates its own bridge network for the project; no other network assumption exists. Rate data come from the configured provider at runtime (outbound HTTPS for `eltoque`; none for `manual`).

## 2. First deployment

Use a project name that is new on this host. **Step 0 refuses** to continue when any container, volume or network of that project, or the backup volume, already exists (it never adopts or reuses them). Do not run this on a host that has data you want to keep: use section 3.

0. **Prove the project is clean:** `sc_assert_clean_project` must print `ok`. Anything else: stop, choose another `SC_PROJECT`, or investigate the listed objects (they are not yours to reuse or delete here).

1. **Select the version and verify the image.**
   ```bash
   export SACACUENTA_VERSION=<VERSION>
   docker image inspect "sacacuenta:$SACACUENTA_VERSION" >/dev/null && echo "image present"
   bash scripts/verify-image.sh "sacacuenta:$SACACUENTA_VERSION"      # expect exit 0, PASS lines, OWNED-* lines and the final "PASS: cleanup verified" line
   ```
   Record the image ID (section 1.2).
2. **Prepare the environment** (sections 1.4 and 1.5), then **validate the configuration twice**:
   ```bash
   sc config -q && echo "compose configuration valid"      # fails if SACACUENTA_VERSION, COOKIE_SECRET or RATE_PROVIDER is missing
   sc run --rm --no-deps --entrypoint node app src/server/config/preflight.mts production && echo "application configuration valid"
   ```
   The second command runs the application's own configuration gate (the same one every container start runs first) with exactly the environment the service will get. It
   prints one redacted line naming the failing variable and rule and exits 1 when the configuration is invalid; it prints nothing and exits 0 when it is valid. It does not touch
   the data (it may create the project's empty Compose network and empty data volume, which `up` reuses; this is why step 0 comes first).
3. **Create the backup volume** (once, for this deployment):
   ```bash
   sc_backup_create                       # must end with: sc_backup_guard: ok: <project>_sacacuenta-backups belongs to deployment <project>
   ```
   It refuses (and changes nothing) when a volume of that name exists. It never reuses, chowns or chmods an existing volume; ownership and permissions (UID/GID 10001, mode 0700) are applied only to the new, verified-empty volume it created, which also receives the label and the marker.
4. **Start the service** (never `--build`, never pull):
   ```bash
   sc up -d --no-build --pull never
   sc ps
   ```
   The data volume `${SC_PROJECT}_sacacuenta-data` is created by Compose and the image's `/data` ownership (UID 10001) applies. If the container does not stay up, go to section 7.4.
5. **Verify.** All of these must hold:
   ```bash
   sc_get /health      # 200  {"status":"ok"}
   sc_get /ready       # 200  {"status":"ready","checks":{"config":true,"dataDir":true,"database":true,"migrations":true}}
   sc_get /version     # 200  {"name":"sacacuenta","version":"<VERSION>","commit":"<git rev-parse HEAD of this release>","buildTime":"..."}
   sc_get /api/ads     # 404  (advertising is OFF, section 9)
   docker inspect --format '{{.Image}}' "$(sc_cid)"     # equals the image ID you recorded for sacacuenta:$SACACUENTA_VERSION
   ```
   `/version` shows the version and commit baked into the image; a value of `unknown` means the image was not built by `release-build.sh`: do not run it as a release.
6. **Confirm persistent storage.**
   ```bash
   docker volume inspect "$SC_DATA_VOLUME" --format '{{.Name}} {{.Driver}}'          # the named volume exists
   docker exec "$(sc_cid)" node -e 'const s=require("fs").statSync("/data/sacacuenta.sqlite");console.log("database bytes",s.size,"uid",s.uid)'   # uid 10001
   ```
   Then prove it survives replacement of the container: `sc up -d --force-recreate --no-build --pull never`, repeat step 5; `docker volume inspect` still reports the same volume.
7. **Take the first backup** (section 5.1) and note its file name. Put the proxy in front only after steps 5 and 6 passed.

## 3. Upgrade (N → N+1)

N is the version running, N+1 the new immutable version. The forward-only migrations of N+1 cannot be undone in place, so **the backup is the only way back** (UPGRADES.md).

1. **Record N and N+1.**
   ```bash
   export SC_PREVIOUS_VERSION=<N>                # the version running now; e.g. 1.2.3
   export SC_NEXT_VERSION=<N+1>                  # the immutable new version; never latest
   docker image inspect --format '{{.Id}}' "sacacuenta:$SC_PREVIOUS_VERSION"      # record: this is the rollback target
   docker image inspect --format '{{.Id}}' "sacacuenta:$SC_NEXT_VERSION"          # record: the upgrade target
   bash scripts/verify-image.sh "sacacuenta:$SC_NEXT_VERSION"                      # expect exit 0
   ```
   Read the `CHANGELOG.md` section of N+1 for new migrations. Both images must exist on the host; keep N until the upgrade is accepted. Optionally rehearse this exact pair on throw-away
   objects first: `bash scripts/rollback-rehearsal.sh "$SC_PREVIOUS_VERSION" "$SC_NEXT_VERSION"` (section 8).
2. **Mandatory pre-upgrade backup, taken while N runs** (section 5.1, which starts with `sc_backup_guard`) and **verified** (section 5.2). Do not continue unless it printed `integrity_check: ok`. Record the file name
   `sacacuenta-<timestamp>.sqlite`; it is the rollback point. Also record the data you will compare afterwards (section 5.4).
3. **Validate the configuration for N+1** (section 2 step 2, with `SACACUENTA_VERSION=$SC_NEXT_VERSION`). A new release may add or tighten configuration; the changelog says so.
4. **Replace the service.**
   ```bash
   export SACACUENTA_VERSION=$SC_NEXT_VERSION
   sc up -d --no-build --pull never           # recreates the container with the new image on the SAME volume
   ```
   N+1 applies its missing migrations itself, in a transaction, before it answers any request.
5. **Post-upgrade checks (all must hold):** section 2 step 5 with the N+1 values (image ID of N+1, `/version` = N+1, `/ready` 200 with all four checks true, `/api/ads` 404); then the
   **data-integrity checks** of section 5.4 against the values recorded in step 2: only what that section lists may differ, the earlier `schema_migrations` rows are
   unchanged, and `restart` applies nothing again (`sc restart app`, repeat the checks). The administrator signs in again after every start.
6. **Accept or abort.** Accept only when step 5 fully holds. Keep the pre-upgrade backup and N's image until you are satisfied. On any failure (container exits, `/ready` not 200, a data check fails,
   a migration error in `sc logs app`): **do not repair the database by hand and never start N on the migrated database** (it refuses, correctly). Roll back (section 4).

## 4. Rollback

Rollback = previous **immutable** image + the **verified pre-upgrade backup** + the existing `restore.sh`, on the **same data volume**. Anything written after the backup is not in it and is lost
(the damaged or migrated database is kept aside as `sacacuenta.sqlite.pre-restore-<timestamp>` for analysis).

1. **Stop and remove the failed service, keeping the volumes** (never `-v`):
   ```bash
   sc down --remove-orphans
   docker volume inspect "$SC_DATA_VOLUME" "$SC_BACKUP_VOLUME" --format '{{.Name}} kept'     # both must still exist
   ```
2. **Restore the backup with the previous image N** (so the backup is checked against N's own migrations; the script refuses corrupt or foreign backups and changes nothing then). First prove that the backup volume is this deployment's and pick the file only from it:
   ```bash
   sc_backup_guard                                          # must print ok; a refusal means this volume is not this deployment's: stop
   sc_ops "$SC_PREVIOUS_VERSION" ro ls -l /backups          # choose the pre-upgrade file recorded in section 3 step 2
   sc_ops "$SC_PREVIOUS_VERSION" ro sh /ops/restore.sh /backups/sacacuenta-<timestamp>.sqlite
   ```
   `restore.sh` itself checks integrity and schema only, not whose backup it is: the identity check is the guard, so never restore a file taken from another deployment's volume.
   Expect exit 0 and the lines `restored: …`, `previous database kept as: /data/sacacuenta.sqlite.pre-restore-…`, `integrity_check: ok`. Exit 1 = refused or failed (nothing changed: try the next older backup),
   2 = usage, 3 = the database is still in use (the application is still running: repeat step 1).
3. **Start N again from its immutable tag:**
   ```bash
   export SACACUENTA_VERSION=$SC_PREVIOUS_VERSION
   sc up -d --no-build --pull never
   ```
4. **Rollback is successful only when all of these hold** (a container that merely started proves nothing):
   - the running container's image ID equals the recorded ID of N; `/version` reports N and the commit of N;
   - `/health` 200, `/ready` 200 with `config`, `dataDir`, `database`, `migrations` all true; `/api/ads` 404;
   - the data-integrity comparison of section 5.4 equals the values recorded before the upgrade (row counts and hashes, `schema_migrations` rows, `integrity_check` = `ok`);
   - an existing visitor session still resolves to the same user (ARC-DOCKER-4/ARC-ID-9: open the site with a browser that visited before, or compare the `users`/`sessions` counts);
   - `sc restart app` followed by the same checks changes nothing.
5. Keep `sacacuenta.sqlite.pre-restore-*` until the post-mortem is done, then delete it yourself (it holds a full copy of the data). Do not retry the upgrade until the cause is understood; a retry uses a **new** version, never a rebuilt tag.

## 5. Backup operations

All backups are online and never a copy of the live files (WAL database; BACKUP_RESTORE.md explains why `cp`, `tar`, `rsync` or a volume snapshot of a running container give a torn database).

### 5.1 Take a backup (the application keeps running)

```bash
sc_backup_guard && sc_ops "$SACACUENTA_VERSION" rw sh /ops/backup.sh --backup-dir /backups
```

Output: `backup: /backups/sacacuenta-<UTC timestamp>.sqlite`, `bytes: <n>`, `integrity_check: ok`. Exit 0 only when the file was written **and** verified. Any other result: nothing was published; fix the cause (disk space, permissions) and repeat.
The result is also left in `/data/backup-status.json`, and Sistema in the panel shows it. It warns after 48 hours without a verified backup.

### 5.2 Verify a backup and its permissions

```bash
sc_backup_guard && sc_ops "$SACACUENTA_VERSION" ro ls -l /backups              # the files, sorted by name = chronological
sc_ops "$SACACUENTA_VERSION" ro stat -c '%a %U:%G %n' /backups /backups/sacacuenta-<timestamp>.sqlite
```

Expect mode `700` for `/backups` and `600` for each file, owner `sacacuenta:sacacuenta` (UID/GID 10001). Content check of a backup: `sc_fp_file` of section 5.4 on the backup file must equal the live fingerprint
taken at the moment of the backup. `restore.sh` verifies the backup again (SQLite integrity and the application schema) before it touches anything.

### 5.3 Recommended schedule and retention (recommendations; no scheduler is shipped)

- At least one backup per day; one immediately before every upgrade, migration or restore; one before any manual change of the data volume. Use the host scheduler you already have to run section 5.1.
- Retention guidance (BACKUP_RESTORE.md): last 7 daily, 4 weekly, 3 monthly, plus the pre-upgrade backup of the current and previous release. The scripts never delete a backup; pruning is yours.
- Copy finished `sacacuenta-*.sqlite` files off the host (they are closed, ordinary files); off-site copy automation, encryption and key management are the operator's responsibility and are not provided.
- A restore drill: restore the newest backup into a **new empty** volume and check it (section 8 does exactly this on throw-away objects); do it at least quarterly and after changing the scripts or the image.

### 5.4 Data-integrity fingerprint (used before/after an upgrade and a rollback)

Prints, for a database file, `table <name> <rows>` and `column <table>.<column> <sha256>` for every table except `schema_migrations`, the recorded `migration` rows and a final `integrity ok`.
A hash for each column, and not for each row, because a new version may add columns to a table that already has rows:

```bash
SC_FP_JS='
const { DatabaseSync } = require("node:sqlite"); const { createHash } = require("node:crypto");
const db = new DatabaseSync(process.argv[1], { readOnly: true }); const q = (n) => "\"" + n + "\"";
for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type=? AND name NOT LIKE ? AND name<>? ORDER BY name").all("table","sqlite_%","schema_migrations").map(r=>r.name)) {
  console.log("table", t, db.prepare("SELECT count(*) AS n FROM " + q(t)).get().n);
  for (const c of db.prepare("PRAGMA table_info(" + q(t) + ")").all().map(r=>r.name)) {
    const h = createHash("sha256"); for (const r of db.prepare("SELECT " + q(c) + " AS v FROM " + q(t) + " ORDER BY rowid").iterate()) h.update(JSON.stringify(r.v) + "\n");
    console.log("column", t + "." + c, h.digest("hex")); } }
for (const r of db.prepare("SELECT id,name,checksum,applied_at FROM schema_migrations ORDER BY id").all()) console.log("migration", r.id, r.name, r.checksum, r.applied_at);
console.log("integrity", db.prepare("PRAGMA integrity_check").all().map(r=>Object.values(r)[0]).join(","));'
sc_fp()      { docker exec "$(sc_cid)" node -e "$SC_FP_JS" /data/sacacuenta.sqlite; }       # the LIVE database, through the running container
sc_fp_file() { sc_ops "$1" ro node -e "$SC_FP_JS" "$2"; }                                    # sc_fp_file <version> /backups/<file>: a backup file
sc_changed() { grep -E '^(table|column|migration) ' "$1" | grep -Fxvf "$2" | cut -d' ' -f1-2; }   # what the first file has and the second does not

sc_fp > "$SC_WORK/fingerprint-before.txt"          # before the upgrade; after it: sc_fp > "$SC_WORK/fingerprint-after.txt"
sc_changed "$SC_WORK/fingerprint-before.txt" "$SC_WORK/fingerprint-after.txt"
```

After an **upgrade**, `sc_changed` must print only what the new version changes on purpose. The new version may add tables and columns, which it does not print. From 1.0.2 to 1.1.0:

| It may print | Why |
|---|---|
| `column admin_sessions.revoked_at` | 1.1.0 closes every administrator session when it starts. Sign in again |
| `table admin_audit` and its columns | One entry, `sessions_close_all`, when a session was closed. The earlier entries stay |
| `sessions`, `users`, `daily_counters` | Visitors who came in between |
| `rate_snapshots`, `provider_health` | Only with `RATE_PROVIDER=eltoque`: rates received in between |

Anything else, above all `products`, `product_acquisition_versions`, `product_additional_costs` or `manual_rates` when nobody used the site in between, means that you must stop and roll back. The same happens at every later restart of 1.1.0: it closes the open administrator sessions and writes one entry.

After a **rollback**, `sc_changed` must print nothing in either direction and the last line must be `integrity ok`. A backup is good when `sc_fp_file <version> /backups/<file>` and `sc_fp`, taken while nothing wrote in between, are equal.
The files hold hashes and counts only, no row content.

### 5.5 Recovery limitations (what is and is not guaranteed)

- A backup is one consistent point in time. Everything written after it is lost when you restore it. There is no point-in-time recovery between backups.
- A backup contains application data only: no `COOKIE_SECRET`, admin credential, provider token or other environment value. Those must be recoverable from your own secret store.
- A backup on the same volume does not survive losing the volume: keep copies elsewhere. No claim is made about the durability of your storage, or about restoring on a different major image than the one that wrote it
  (restore with the image that matches the backup's migrations).
- Free space: a restore needs room in the data volume for one staging copy plus the kept `.pre-restore-*` copy.

### 5.6 Adopting an existing backup volume (explicit, opt-in; nothing is migrated automatically)

Only for a backup volume that **already exists** and that **only this deployment** has ever used (for example the shared `sacacuenta-backups` of an earlier version of this runbook). The helpers never rename, relabel, migrate or modify the volume's owner, mode or content, and
nothing adopts a volume on its own. Docker cannot add a label to an existing volume, so adoption writes the marker file only.

```bash
SC_PROJECT=<this deployment>                    # explicit selection of the deployment ...
SC_BACKUP_VOLUME=<the existing volume's name>   # ... and of the volume (the default name is replaced on purpose)
sc_backup_adopt "$SC_PROJECT" "$SC_BACKUP_VOLUME" --confirm-exclusive-use       # you assert: no other deployment uses this volume
sc_backup_guard                                                                  # must print ok
```

`sc_backup_adopt` checks, in this order, and stops at the first failure without writing: the named deployment and volume equal the shell's `SC_PROJECT` and `SC_BACKUP_VOLUME`; the volume exists; an existing marker is read **before** anything is written
(a marker naming this deployment: nothing to do; naming another deployment, unreadable or malformed: refused; it is never overwritten); a label naming another deployment is refused; the volume is readable by UID 10001 and holds only `sacacuenta-<timestamp>.sqlite` backup files
(anything else is ambiguous: refused). Only then it creates `.sacacuenta-deployment` with `wx` (it fails rather than overwrite) and runs `sc_backup_guard`. If the volume is not writable by UID 10001 it refuses; fix the permissions yourself, deliberately, outside this procedure.
The helper cannot know whether another deployment also used the volume: that is what `--confirm-exclusive-use` records, and it is your responsibility. Two deployments that shared one volume must **not** adopt it twice: give each its own volume (`sc_backup_create`) and copy only the files of that deployment into it.

### 5.7 Limits of the backup-volume guard

- It is a **documented operator procedure** that the commands in this runbook invoke; Docker does not enforce it. Nothing prevents a hand-written `docker run -v <volume>:/backups …`, another tool, or a shell whose `SC_PROJECT` / `SC_BACKUP_VOLUME` were changed, from reading, writing or restoring any volume.
- The marker is a file inside the volume: anyone who can write the volume can create or change it. The guard protects against accidents (wrong volume, wrong project), not against a malicious operator or against another process with write access to the volume.
- The guard is a check followed by use; a volume replaced in between is not detected. Run the documented steps one at a time on a host with no concurrent operator.
- Backup files carry no deployment identity themselves; a file copied by hand into another deployment's volume is indistinguishable from its own backups.
- The guard and the helpers need the image `sacacuenta:$SACACUENTA_VERSION` to exist locally.

## 6. Disaster recovery onto a new empty volume

When the data volume is lost: create a new project/volume with section 2 steps 1–4 (the application starts with an empty database), `sc down`, then restore the newest verified backup with
`sc_backup_guard && sc_ops "$SACACUENTA_VERSION" ro sh /ops/restore.sh /backups/<file>`, `sc up -d --no-build --pull never`, and verify as in section 4 step 4. If the backup volume itself was lost, create a fresh one with `sc_backup_create` and put your off-site copy into it before restoring; never point `SC_BACKUP_VOLUME` at a volume that belongs to another deployment. Use the image version that wrote the backup (or a newer one: it migrates forward).

## 7. Incident checklists

For every incident: note the time, the running version and image ID, and the request id (`X-Request-Id`) of failing requests ([MONITORING.md](MONITORING.md) section 8). Do not delete `sacacuenta.sqlite*` files or any volume while diagnosing.

### 7.1 elTOQUE rates unavailable (stale, expired or no rates)

1. `sc_get /ready` and `sc_get /health`: the application is up; stale rates do not make it not-ready. Inspect `GET /api/rates` on the site: `data.rates[].status` is `FRESH`, `STALE`, `EXPIRED` or `UNAVAILABLE`.
2. Check the configured provider: `RATE_PROVIDER` in `$SC_ENV` (`manual` needs a manually recorded rate; `eltoque` needs its credential, `ELTOQUE_API_TOKEN_FILE` or `ELTOQUE_API_TOKEN`, and outbound HTTPS to the provider).
3. For `eltoque`: open `/admin/eltoque`. It says whether the key is missing or rejected, elTOQUE asked to wait, it does not answer, its answer is not valid or the server's clock is wrong, and when the next attempt is. After a rejected key the automatic requests stop until the key changes or "Probar conexión" works. A currency shown as "No publicada" is no longer in elTOQUE's answers and needs a manual rate. Look for `error` records in `sc logs --since 1h app`; there is no dedicated provider-failure log record
   (MONITORING.md section 7). Do not paste the token anywhere.
4. Last-known data stay available as `STALE` until `RATES_STALE_MAX_AGE_SECONDS` (default 172800 s), then `EXPIRED`. That limit is for automatic rates only: a manual rate stays valid until you revoke it or its end date arrives, whatever its age, and is shown with its age. A `FALLBACK` is used when it is newer than the last automatic rate, or when the automatic rate is `EXPIRED` or missing; save it again to confirm it with a new date. An `OVERRIDE` is always used. Decide with the operator whether to switch the release to `RATE_PROVIDER=manual` (edit `$SC_ENV`, `sc up -d --no-build --pull never`, verify section 2 step 5).
   After a failed synchronization the stored rate is the last known one: it is shown as `STALE` and as a fallback, and a manual `FALLBACK` entered after it is used instead. The same happens when no synchronization has run for twice the interval (for example, the key was removed), and when the last one was interrupted or its result could not be stored: the page then says "Sincronización sin terminar". Which values are current is decided by the identity of the synchronization that brought them (`provider_sync_state`, `provider_instruments.sync_id`), never by comparing times.
   If the database refuses writes, nothing is sent to elTOQUE and the failure is logged; it is tried again every minute (see 7.2 and 7.3).
   Where each fact comes from is stored with it, and changing `RATE_PROVIDER` or `ELTOQUE_SIMULATED` does not rewrite it: `provider_instruments.is_mock` for the value, `unpublished_is_mock` for the withdrawal, and `absence_is_mock` in `provider_sync_state` for the currencies that were never announced (1 simulated, 0 real, `NULL` unknown). Failures (`provider_health.is_mock`), the last attempt and the wait (`attempt_is_mock` and `wait_is_mock` in `provider_sync_state`) have theirs too. "Sin confirmar" means that it was stored before migrations 0013 to 0015 recorded it; the next complete synchronization settles values, withdrawals and absences, while old rows of the error log stay unconfirmed.
   "Dato descartado" is not "No publicada": the currency did come in an answer, but its entry was damaged or repeated. It is kept in `provider_rejections` until a usable entry, or a complete answer without the currency, replaces it. "Publicación sin confirmar" means that no complete answer has said yet whether the currency is published. In both cases a manual rate works as usual.
   A wait is respected whoever asked for it: one that a simulation got also holds the real service after changing the configuration, and the page says who asked for it.
   What the synchronization respects, and what a restart changes:
   - After a 429 nobody asks, not even with the buttons, for the whole time elTOQUE gave in `Retry-After`: whole seconds from 1 to 999999999 (about 31 years; more counts as that). A date, zero, a negative number, or a value that repeats the credential is not usable: then 1 minute, doubling up to 30. While the server runs, the wait is measured on a clock that adjusting the server's time does not change.
   - That wait is stored, whether a synchronization or a connection test got it. **A restart respects the rest of it**, buttons included, and the doubling goes on. The rest is calculated with the server's clock: if the clock was moved back, it is never longer than the original wait; if it was moved forward, it is shorter. If the database refused to store the wait (the page says so), a restart loses it. After a 429 to a synchronization, the automatic one also waits at least one full interval.
   - A new key does not end a wait. If elTOQUE sent an absurd time by mistake, and only after confirming that with them: `sc stop app`, then `docker run --rm "${SC_HARD[@]}" --entrypoint node -v "$SC_DATA_VOLUME:/data" "sacacuenta:$SACACUENTA_VERSION" -e 'const{DatabaseSync}=require("node:sqlite");new DatabaseSync("/data/sacacuenta.sqlite").exec("UPDATE provider_sync_state SET wait_from = NULL, wait_until = NULL, unknown_waits = 0")'`, then `sc up -d --no-build --pull never`.
   - The pause of one minute between two clicks of the same button is only in memory.
   - A rejected key is also only in memory: after a restart it is tried once more, and the automatic requests stop again if it is still rejected.
   - After any other failure, or an interrupted synchronization, a restart tries at once. After a success it respects the interval, unless that success came from a simulation and the real service is configured now, or the other way round: then it asks at once.
   When elTOQUE's answer has damaged entries:
   - an entry with a readable code and an unusable value (text, zero, or more than six decimals, which is never rounded) is skipped and counted; that currency keeps its last known value, which ages as usual;
   - a currency that comes more than once contradicts itself: all its entries are discarded and counted, and it keeps its last known value too;
   - an entry whose code cannot be read could be any currency, so that answer withdraws **none**: a currency missing from it keeps its last known value until an answer without such an entry confirms that it is gone;
   - an answer without a single usable rate, with a wrong date, or that repeats the credential is refused whole. The administration shows "Respuesta no válida" and nothing is stored.
   Traceability: a synchronization asked for by the administrator leaves a `rates_sync` row in `admin_audit`, in the same transaction as the rates. The identity of a synchronization is the `id` of its row in `provider_health` and the `set_id` of the values it added to `rate_snapshots`. If the click joined one that was already running, it leaves `rates_sync_join` with its own request id. Connection tests and attempts that did not work change nothing and leave no audit row; failed synchronizations are in `provider_health`.
5. Recovery is confirmed when `/api/rates` reports `FRESH` again for the quoted currencies.

### 7.2 Database not ready (`/ready` 503, `"database":false` or `"migrations":false`)

1. `sc_get /health` (up?) and `sc_get /ready` (which check is false). `sc logs --tail 100 app` and look for `startup migrations skipped: database unavailable` (code only, never a path).
2. `dataDir` false: the volume is missing, read-only or full (7.3). `database`/`migrations` false: the database file is damaged or a migration failed.
3. Stop touching the volume. Take no raw copy. If a verified backup exists, follow section 4 steps 1–5 with the **current** version as the target (`SC_PREVIOUS_VERSION=$SACACUENTA_VERSION`); the damaged database is kept as `.pre-restore-*`.
4. The rehearsal injects exactly this failure (the database file overwritten with garbage; `/ready` 503, `"database":false`) and recovers it by this procedure.

### 7.3 Disk full

1. Symptoms: `/ready` 503 with `"dataDir":false`, write errors in `sc logs app`. Check free space on the Docker data directory and the volumes (`docker system df -v` is read-only; `df -h /var/lib/docker`).
2. Free space **without touching the database**: delete old finished backups (5.3), delete `sacacuenta.sqlite.pre-restore-*` files that are no longer needed, remove unneeded images **by explicit name** (`docker image rm sacacuenta:<old version>` once it is not a rollback target).
   Never run `docker system prune` or `docker volume prune`: they can delete volumes and images you need.
3. If the disk is the data volume's own, extend it (host procedure) or restore into a larger volume (section 6).
4. Confirm: `/ready` 200, then a fresh backup (5.1) prints `integrity_check: ok`.

### 7.4 Failed deployment (first deployment or an N→N+1 start)

1. `sc ps`, `sc logs --tail 100 app`. An invalid configuration prints one redacted line `invalid configuration` with the variable and rule, and the container exits (the entrypoint runs the same gate as section 2 step 2); fix `$SC_ENV` or the override.
2. `sc config -q` failing = a missing `SACACUENTA_VERSION`, `COOKIE_SECRET` or `RATE_PROVIDER`.
3. `docker image inspect "sacacuenta:$SACACUENTA_VERSION"` failing = the image is not on the host (this runbook never pulls or builds).
4. `sc down --remove-orphans` (keeps the volume), correct the cause, `sc up -d --no-build --pull never`. A first deployment has no data to lose; an upgrade failure that touched the database is section 3 step 6 / section 4.

### 7.5 Failed upgrade

Follow section 3 step 6: abort and roll back (section 4). Typical causes: a migration failed (the process exits non-zero and the migration was rolled back), invalid new configuration, `/ready` never 200, a data check differs. Do not start N on the migrated database; it refuses with
`schema_migrations records … which is not in the migration set` and changes nothing.

### 7.6 Failed restore

`restore.sh` exits 1 (corrupt, truncated, empty, non-SQLite or foreign backup, or a failed post-restore check): the active database is unchanged — try the next older backup, never edit a backup. Exit 3: the application still holds the database — `sc down` first. Exit 2: usage (the backup path must be a path inside the container, `/backups/<file>`).
If every backup is refused, stop, keep the volumes and escalate to the operator; do not create an empty database over the damaged one.

### 7.7 `COOKIE_SECRET` rotation (ARC-ID-9) and session/profile consequences

- **Effect.** Visitor sessions are hashed with plain SHA-256 and never use `COOKIE_SECRET`: after rotating it, every existing `sc_session` cookie still resolves to the same stored anonymous user, and no profile, product, rate or admin data is orphaned.
  Rotation invalidates only **short-lived derived tokens** signed with the old secret (advertising impression/click tokens; any token expires within one hour anyway). Admin sessions are not derived from it.
- **Procedure.** (1) Take a backup (5.1). (2) Generate a new value (`openssl rand -base64 48`) and replace `COOKIE_SECRET` in `$SC_ENV` (mode 0600, never echoed). (3) `sc up -d --no-build --pull never` recreates the container (the same version). (4) Verify section 2 step 5 and that a browser that visited before still sees its data
  (the user/session counts of section 5.4 are unchanged). (5) Destroy the old value everywhere it was stored.
- **Note.** Rotation is not rehearsed by `rollback-rehearsal.sh` (it uses one fixed fake secret); the ARC-ID-9 contract is covered by the repository's automated tests, and the rehearsal does assert that an existing identity cookie keeps resolving across the upgrade and the rollback.
- **Compromise.** If the old secret leaked, rotating it is correct and sufficient for derived tokens; it cannot and does not need to log users out, because sessions never depended on it.

## 8. Rollback rehearsal

```bash
bash scripts/rollback-rehearsal.sh                                  # builds N and N+1 from the committed tree (needs network for the build)
bash scripts/rollback-rehearsal.sh <previousVersion> <candidateVersion>   # or uses two existing local images sacacuenta:<version>; nothing is built, pushed or pulled
```

It needs only `bash`, `docker` + Compose and (when building) `git`, `tar`. Exit 0 and a final line `RESULT: PASS (…)` mean **every** assertion passed; any failure prints `FAIL:` and the final line `RESULT: FAIL` (exit 1); exit 2 = usage; `latest` is refused.
It renders the real `compose.yaml` (`docker compose config`, read-only) under a unique project name (`sacacuenta-rr-<UTC time>-<20 hex digits derived from a 128-bit random run token>`) and creates the application container from that rendering (see *Container lifecycle* below), with no host port, a throw-away data volume, backup volume and network (the two volumes are anonymous volumes owned by two anchor containers, see *Volume lifecycle*), a visibly fake `COOKIE_SECRET`, `RATE_PROVIDER=manual` and synthetic data.

Ownership and collision rules:

- **Pre-check.** Before anything is created it refuses (`REFUSED: …`, exit 1, nothing created, modified or removed) when a container (by Compose project label or by name), volume, network or, in build mode, image tag that it would create, adopt or overwrite already exists. A random name is never trusted on its own.
- **Ownership token.** Every object the run creates carries the label `org.sacacuenta.rollback-rehearsal.token=<run token>` (images: `…image-token`, so containers do not inherit it from an image). The script creates the network and the two anchor containers with their anonymous volumes itself, inspects each one immediately and continues only when the token matches; before any of that, the configuration is validated twice, for both versions. **Source validation:** `docker compose config` normally *drops* unused top-level network and volume declarations from its output (Compose 5.6.0), so a check of that output alone never sees them. The rehearsal therefore also validates the **source** rendering, `docker compose config --no-interpolate`, which Compose produces from the merged `compose.yaml` and the generated override (anchors, merge keys, `extends` and `include` resolved by Compose itself, not by a parser of ours) and which keeps every declaration, used or unused; in build mode this happens before the first image is built, using the pinned node base image of the Dockerfile, in argument mode with the two images you named. Values stay uninterpolated (only keys and shapes matter here); a source that depends on an interpolated path, such as an `include` whose file name contains `${SACACUENTA_VERSION}`, cannot be rendered that way and is refused (fail closed). **Rendered validation:** the same checks then run on the normal rendering. In both, **every** top-level network and volume declaration and every nested property of it (`driver`, `driver_opts`, `labels`, `ipam`, `internal`, `attachable`, `enable_ipv6` and any other), used or not, for both versions, must be exactly the plain external default network and the plain external data volume the rehearsal creates itself; an extra or unused declaration, a non-empty network `ipam` or any other setting the rehearsal does not map is refused (`unsupported compose configuration: …`, exit 1) before a network, volume or container exists, never silently ignored. After they are created the network and the volumes are inspected and must be the plain objects those declarations describe. The generated override declares the volume and the network `external`,
  so Compose never creates, adopts or deletes a volume or network; the application container carries the token. Every container of the project must carry it, and any start, stop, restart or removal first checks that the recorded container still exists with the token.
- **Cleanup.** Only objects registered after that verification are removed. Containers, networks and images are removed by their exact id after re-verifying identity and token; there is no `compose down --volumes`, no prune, no wildcard and **no `docker volume rm`** (see *Volume lifecycle*). An object whose ownership cannot be proven (a look-alike with the right name, a container of the project without the token, an anchor that vanished, a volume that is still referenced) is **left untouched** and reported as
  `MANUAL INTERVENTION REQUIRED: …`; an incomplete or unverifiable cleanup makes the run exit 1 with `RESULT: FAIL`, never `RESULT: PASS`.
- **Volume lifecycle.** Docker can remove a volume only by *name*, so "check the token, then `docker volume rm <name>`" can delete a replacement that is not ours (reproduced against the previous version: exit 0, `RESULT: PASS`, replacement deleted). The rehearsal therefore never removes a volume by name. The data and backup volumes are **anonymous** volumes (random 64-hex names, labeled with the run token) created together with two never-started, token-labeled **anchor containers** (`<project>-anchor-data`, `<project>-anchor-backups`; any volume the image itself declares is created labeled too). While an anchor exists nobody can remove or replace its volumes (`volume is in use`, with or without `-f`); the application and the one-off containers only mount them by name. At the end the other containers are removed by id, then each anchor with `docker rm -v <anchor id>` after its own token and its volumes' tokens are re-checked, so the daemon removes the volumes together with the container they belong to. If a volume is still referenced by another container, or an anchor vanished or was replaced, the volume is **left in place**, the script reports it and exits 1 without `RESULT: PASS` and deletes nothing more; clean up by hand after inspecting what references it (`docker ps -a --filter volume=<name>`).
- **verify-image ownership.** `scripts/verify-image.sh` creates two containers per invocation (the runtime container and a static container for the filesystem export). Docker would create an *unlabeled* anonymous volume for each `VOLUME` the image declares (`/data`) and the old script never removed it. The script now draws a 128-bit token (the rehearsal passes a fresh one per image in `SACACUENTA_VERIFY_IMAGE_TOKEN`), labels every container with `org.sacacuenta.verify-image.token=<token>` and mounts every declared volume path explicitly as an anonymous volume labeled with the same token, so each volume exists only because, and is owned by, the container created with it. Right after each create it verifies the container id, its token and every volume it mounts (64-hex anonymous name, token label) and prints `OWNED-CONTAINER <id>` and `OWNED-VOLUME <name>`. On every exit (success, failure, `INT`, `TERM`, `HUP`) it re-checks id and token and removes each container with its anonymous volumes by exact id (`docker rm -f -v <id>`: no `docker volume rm`, no prune, no name or prefix deletion), then proves that every registered volume is gone and that nothing carrying the token is left, and only then prints `PASS: cleanup verified: …` and, if no assertion failed, `verify-image: all assertions passed`. A volume that survives (for example because a foreign container attached to it) is **not** removed: it is reported as `MANUAL INTERVENTION REQUIRED` with the referencing containers and the exit status is 1. The rehearsal checks, per invocation, that every object the script reported is gone and that nothing carries that invocation's token, and it never removes any of them itself; a leftover ends the run with `RESULT: FAIL`. A `SIGKILL` or power loss leaves the labeled objects: list them with `docker ps -a --filter label=org.sacacuenta.verify-image.token` and `docker volume ls --filter label=org.sacacuenta.verify-image.token`, inspect them and remove them deliberately.
- **Signals.** `EXIT`, `INT`, `TERM` and `HUP` run one single-shot cleanup (a second invocation does nothing). Bash runs the trap after the foreground Docker command that is executing finishes. After `SIGKILL` or a power loss nothing runs: the labeled objects stay on the host; list them with
  `docker ps -a --filter label=org.sacacuenta.rollback-rehearsal.token`, `docker volume ls --filter label=…` and `docker network ls --filter label=…`, compare the label value with nothing you do not own, and remove them yourself deliberately. The script never deletes unidentified leftovers.
- **Container lifecycle.** The rehearsal never lets Compose create, recreate, start, stop or remove a container. Compose only renders the configuration (`docker compose config`, read-only). A small mapper (run inside the image being deployed, no network) turns the rendered JSON into the arguments of **one** `docker create --name <project>-app-1 …`; it knows exactly the settings `compose.yaml` uses (image, environment, named data volume, read-only root, `/tmp` tmpfs, restart policy, labels, the default network with alias `app`, no published port) and **fails the run on any other setting** instead of omitting it. After the create, the script checks the container against the rendering (image id, read-only root, restart policy, no extra capabilities or privileges, no published port, the single named volume, the run network) and that every container of the project carries the run token. Every later start, stop, restart and removal uses the exact 64-hex container id returned by that create, after its token is re-checked.
  - *Provided by the Docker daemon:* `docker create --name` is refused atomically when a container of that name exists; the daemon never lets two containers share an id; operations by id cannot reach another container.
  - *Provided by the script:* the pre-check, the token checks, refusing to continue when any other container of the project exists, `MANUAL INTERVENTION REQUIRED` and exit 1 (never `RESULT: PASS`) for any foreign container, and the cleanup that removes only token-labeled objects. A foreign container is reported and left exactly as it was; none is adopted, renamed, stopped, started, recreated or removed.
  - *Not a rehearsal property but a Compose property you must respect in operation:* `docker compose up -d` (used in the operator procedure above) finds containers by project label, **recreates** one whose configuration differs, and **removes** surplus containers of the same service, **including ones you did not intend**, even with `--no-recreate`. Use a project name that belongs to one deployment only and check `docker ps -a --filter label=com.docker.compose.project=<project>` before deploying. The rehearsal therefore exercises the same rendered configuration, not the `up` command itself.
- **Limits.** Container, network and image operations are check-then-use free (an id is immutable and the token is a label that cannot change). Volumes are removed only as part of `docker rm -v <anchor id>`; whether the daemon's internal release-then-remove of an anonymous volume is atomic against a hostile actor cannot be proven from outside, and a foreign container that references an anchored volume only makes the run report it and leave the volume. The network is created before the anchors, so a collision there is detected by the creation check, not prevented. The objects of `scripts/verify-image.sh` are owned by that script (see *verify-image ownership* above), not by this run's token. The token is an ownership marker visible in `docker inspect`, not a secret, and the daemon is trusted: anyone with unrestricted access to the Docker daemon (root-equivalent) can forge the token or change any object, and is out of scope. The rehearsal does not claim to resist that actor, and it never claims that a collision is impossible, only that none of the checked collisions is acted on.

Sequence it asserts (each step prints `PASS:`):

1. prerequisites and image identity: Docker/Compose versions, both images exist under immutable tags, their image IDs and `APP_VERSION` are printed; the rendered compose configuration has the exact immutable image, `ADS_ENABLED "false"`, no `:latest`, no host port, and an unset `SACACUENTA_VERSION` is refused;
2. `scripts/verify-image.sh` passes for both images and each invocation is proven to have removed its own containers and anonymous volumes; the whole rendered configuration is validated before anything is created, then the run-owned network and the two anchors with their anonymous volumes are created and verified (token) before N is deployed;
3. N is created and started from the rendered `compose.yaml` (exact-name `docker create`, then `docker start` by id); `/health`, `/ready`, `/version` and `/api/ads` (404) are checked and the running container's image ID equals the recorded one;
4. synthetic data (an anonymous identity, 25 users, 40 rate snapshots) survive a restart;
5. the mandatory online pre-upgrade backup is taken, verified (`integrity_check: ok`, file mode 0600, directory 0700) and equals the live data;
6. N+1 is deployed over the same volume: tables unchanged, the missing migration applied once, the identity cookie still resolves; new data are then written (they will be lost by the rollback, by design);
7. **failure injection**: N+1 is stopped, its database file is overwritten with synthetic garbage, N+1 is started: the container runs but `/ready` is 503 with `"database":false`;
8. **rollback**: the failed container is removed by id (volumes kept), `restore.sh` from N restores the backup, N is redeployed from its immutable tag; image ID, `/version`, `/ready`, `integrity_check`, **every table's row count and SHA-256**, the recorded migrations and the identity cookie equal the pre-upgrade state, the post-upgrade data are gone,
   the damaged database is kept as `sacacuenta.sqlite.pre-restore-*`, a restart changes nothing, ads stay off;
9. cleanup by verified ownership, then `RESULT: PASS` only if nothing was left over.

Last verified (this repository): build mode and argument mode exit 0 with `RESULT: PASS` on Docker 29.9.0 / Compose 5.6.0 and leave the Docker inventory (containers, volumes, networks, images) exactly as it was; `scripts/verify-image.sh` removed its two containers and two token-labeled anonymous volumes by exact id on success, on a forced `docker export` failure and on `SIGTERM`, and with a foreign container attached to one of its volumes it left that volume and container untouched, reported `MANUAL INTERVENTION REQUIRED` and exited 1 (the rehearsal then ended `RESULT: FAIL`); the old script was shown to leave an unlabeled anonymous volume; the mapper refuses an unused or additional top-level network or volume declaration and every nested property (the previous mapper accepted them), and the rehearsal refuses a rendered default-network `ipam` or `driver` before anything is created; was rejected because Compose had removed unused declarations before the mapper saw them (a full rehearsal with an unused `driver: local` volume and an unused `macvlan` network printed `RESULT: PASS`); closes that with the source validation described above; all on disposable resources identified by exact id (scratch copies and a PATH shim for fault injection only; no permanent test). The mapper still refuses `cap_add`, `command`, a bind mount, `privileged`, `healthcheck` and a published port (re-run on the rendered JSON of this version); the volume-replacement and container-collision matrices were not repeated (the anchor and container-lifecycle code they exercise is unchanged apart from the added checks described above).
The rehearsal proves the mechanism on throw-away objects and synthetic data. It does not prove anything about your production data or host; run the real procedure on your data only with section 3's backup in place.

## 9. Advertising stays disabled

Advertising is OFF by default and nothing in this runbook enables it (ARC-ADS-1/2; activation needs gate G-CPG and an explicit operator decision, not covered here). Verify after **every** deployment, upgrade, rollback and restart:

```bash
sc_get /api/ads                                                        # the first line must be 404 while ads are off (204 would mean ON)
sc config | grep -E 'ADS_ENABLED'                                      # must show ADS_ENABLED: "false"  (this output has no secret on these lines; do not print the whole config)
docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$(sc_cid)" | grep -E '^ADS_(ENABLED|GATE_APPROVAL_REF)='     # ADS_ENABLED=false; no ADS_GATE_APPROVAL_REF
grep -rn 'ADS_ENABLED=true' compose.yaml "$SC_OVERRIDE" "$SC_ENV" || echo "no ADS_ENABLED=true in the deployment files"
```

`ADS_ENABLED` is fixed to `"false"` in `compose.yaml`; do not add `ADS_ENABLED` or `ADS_GATE_APPROVAL_REF` to the override or the env file unless the operator has recorded the G-CPG decision.

## 10. Verification checklist (copy per deployment)

| Step | Command / source | Expected |
|---|---|---|
| version immutable | `echo "$SACACUENTA_VERSION"` | a SemVer tag, never `latest` |
| image identity | `docker inspect --format '{{.Image}}' "$(sc_cid)"` | the recorded image ID |
| image verified | `bash scripts/verify-image.sh sacacuenta:$SACACUENTA_VERSION` | exit 0 |
| `/health` | `sc_get /health` | 200 |
| `/ready` | `sc_get /ready` | 200, four checks true |
| `/version` | `sc_get /version` | version and commit of the release |
| ads off | `sc_get /api/ads` | 404 |
| backup | section 5.1/5.2 | `integrity_check: ok`, 0600/0700 |
| data integrity | section 5.4 | equal to the recorded values |
| no `:latest` | `grep -rn ':latest' compose.yaml "$SC_OVERRIDE"` | no match |
