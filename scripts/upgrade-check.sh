#!/usr/bin/env bash
# Author: Roberto Martin — www.getconnection.us
#
# Rehearse an image upgrade N -> N+1 on one persistent volume, and the supported rollback, with real Docker
# (ARC-DOCKER-4, ARC-DB-2, ARC-DB-3; ARC-DB-6 through scripts/backup.sh and scripts/restore.sh).
#
#   bash scripts/upgrade-check.sh <oldTag> <newTag>
#
#   <newTag>  a LOCAL image that already exists (N+1, for example the one `scripts/release-build.sh` built). It is never built,
#             pushed or modified here.
#   <oldTag>  the previous release (N). If that local image does not exist, a labeled BASELINE is built under that name from
#             the committed tree (`git archive HEAD`) with the newest migration file removed: the build with fewer migrations
#             (N). A baseline built here is removed again at the end; an image that already existed is never
#             removed.
#
# Both tags must name an explicit tag or digest (`:latest` / no tag is refused, ARC-DOCKER-7). Nothing is pushed or pulled and
# no registry is contacted by this script (a baseline build may need the base image and npm packages, as any `docker build`).
#
# The scenario (every step asserts, any failure stops with rc 1; resources are removed on every exit path):
#   1. N starts on a new named volume; sessions (the persistent identity cookie) and deterministic rows are created; N restarts
#      and everything is still there.
#   2. MANDATORY pre-upgrade backup: scripts/backup.sh runs inside N while it is live; the backup is verified (integrity_check)
#      and must equal the live data. The upgrade does not start without it.
#   3. N is removed (the volume is not); N+1 starts on the SAME volume: the data and the old identity cookie are intact, the
#      missing migrations were applied exactly once (earlier rows byte-identical), and a restart of N+1 applies nothing again.
#   4. Unsafe downgrade: N started against the migrated volume refuses to start with a clear migration error and changes nothing.
#   5. Supported rollback: N+1 is removed, scripts/restore.sh (run from N) puts the pre-upgrade backup back, N starts on it and
#      data, schema_migrations and the identity cookie are exactly the pre-upgrade ones.
# Only objects named with this invocation's unique prefix are created, used and removed.
#
# Needs bash, docker, git and tar on the host; the containers only need what the image has (node, /bin/sh).
# Exit status: 0 every assertion passed, 1 a check failed, 2 usage.

set -Eeuo pipefail

readonly RUNTIME_UID='10001'
# Visibly fake, non-secret value passed to the containers BY NAME (`-e COOKIE_SECRET`), never on a command line or in the output.
readonly TEST_COOKIE_VALUE='test-only-not-a-secret-upgrade-check-0123456789abcdef'
export COOKIE_SECRET="${TEST_COOKIE_VALUE}"
readonly PREFIX="sacacuenta-p10t04-$(date -u +%Y%m%d%H%M%S)-$$-${RANDOM}"
readonly VOLUME="${PREFIX}-data"
readonly BACKUPS="${PREFIX}-backups"
readonly ROOT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
readonly HARDENING=(--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges)

old_tag=''
new_tag=''
baseline_built=0
build_dir=''
containers=()

pass() { printf 'PASS: %s\n' "$1"; }
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}
usage() {
  printf 'usage: bash scripts/upgrade-check.sh <oldTag> <newTag>\n' >&2
  exit 2
}

verify_cleanup() {
  local leftovers=''
  leftovers+=$(docker ps -a --filter "name=${PREFIX}" --format '{{.Names}}' 2>/dev/null || true)
  leftovers+=$(docker volume ls --filter "name=${PREFIX}" --format '{{.Name}}' 2>/dev/null || true)
  if [[ "$baseline_built" == 1 ]] && docker image inspect "$old_tag" >/dev/null 2>&1; then leftovers+="${old_tag}"; fi
  [[ -z "$build_dir" || ! -e "$build_dir" ]] || leftovers+="${build_dir}"
  if [[ -n "$leftovers" ]]; then
    printf 'FAIL: cleanup left objects of this invocation behind: %s\n' "$leftovers" >&2
    return 1
  fi
  pass 'cleanup removed every container, volume, baseline image and build directory created by this invocation'
}

cleanup() {
  local status=$?
  trap - EXIT
  local name
  for name in "${containers[@]}"; do docker rm -f "$name" >/dev/null 2>&1 || true; done
  docker volume rm -f "$VOLUME" "$BACKUPS" >/dev/null 2>&1 || true
  if [[ "$baseline_built" == 1 ]]; then docker image rm "$old_tag" >/dev/null 2>&1 || true; fi
  if [[ -n "$build_dir" && "$build_dir" == */sacacuenta-upgrade-check.* ]]; then rm -rf -- "$build_dir"; fi
  verify_cleanup || status=1
  exit "$status"
}

# ---- arguments -------------------------------------------------------------------------------------------------------

[[ $# -eq 2 ]] || usage
old_tag=$1
new_tag=$2
valid_ref() {
  [[ $1 =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*(:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}|@sha256:[0-9a-f]{64})$ ]] && [[ $1 != *:latest ]]
}
valid_ref "$old_tag" || { printf 'upgrade-check: <oldTag> must be an image reference with an explicit tag or digest, never :latest\n' >&2; usage; }
valid_ref "$new_tag" || { printf 'upgrade-check: <newTag> must be an image reference with an explicit tag or digest, never :latest\n' >&2; usage; }
[[ "$old_tag" != "$new_tag" ]] || { printf 'upgrade-check: <oldTag> and <newTag> must differ\n' >&2; usage; }

# From here on objects may be created: every exit path cleans up (usage errors above create nothing and touch no Docker object).
trap cleanup EXIT

command -v docker >/dev/null 2>&1 || fail 'Docker CLI is unavailable'
docker version >/dev/null 2>&1 || fail 'Docker daemon is unavailable'
docker image inspect "$new_tag" >/dev/null 2>&1 || fail "the new image ${new_tag} does not exist locally (build it first; this script never builds N+1)"

# ---- node programs that run INSIDE the containers (data and cookies never leave them except as the printed digests) --------

# Prints one line per fact. `table <name> <rows> <sha256>` for every table except schema_migrations, `migration <id> <name>
# <checksum> <applied_at>` for each recorded migration, `integrity <result>`. argv[1] = database file.
readonly FINGERPRINT_JS='
const { DatabaseSync } = require("node:sqlite");
const { createHash } = require("node:crypto");
const db = new DatabaseSync(process.argv[1], { readOnly: true });
const names = db.prepare("SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE ? AND name <> ? ORDER BY name").all("table", "sqlite_%", "schema_migrations").map((r) => r.name);
for (const name of names) {
  const rows = db.prepare("SELECT * FROM \"" + name + "\" ORDER BY rowid").all();
  console.log("table " + name + " " + rows.length + " " + createHash("sha256").update(JSON.stringify(rows)).digest("hex"));
}
for (const r of db.prepare("SELECT id, name, checksum, applied_at FROM schema_migrations ORDER BY id").all()) console.log("migration " + r.id + " " + r.name + " " + r.checksum + " " + r.applied_at);
console.log("integrity " + db.prepare("PRAGMA integrity_check").all().map((r) => Object.values(r)[0]).join(","));
db.close();
'

# The migration files shipped in the image, in the same shape: `migfile <id> <name> <sha256 of the file bytes>`.
readonly MIGFILES_JS='
const fs = require("node:fs");
const { createHash } = require("node:crypto");
for (const f of fs.readdirSync("/app/migrations").filter((n) => n.endsWith(".sql")).sort()) {
  const m = /^(\d{4})_(.+)\.sql$/.exec(f);
  console.log("migfile " + Number(m[1]) + " " + m[2] + " " + createHash("sha256").update(fs.readFileSync("/app/migrations/" + f)).digest("hex"));
}
'

# Deterministic synthetic rows in tables that exist in every release (users, rate_snapshots). argv[1] = database file.
readonly POPULATE_JS='
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1], { timeout: 5000 });
const uuid = (n) => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
const T = "2026-09-21T20:00:00.000Z";
db.exec("BEGIN IMMEDIATE");
for (let i = 1; i <= 25; i++) db.prepare("INSERT INTO users (id, created_at, last_seen_at, status) VALUES (?, ?, ?, ?)").run(uuid(i), T, T, "ACTIVE");
const codes = ["USD", "EUR", "MLC", "CAD"];
for (let i = 1; i <= 40; i++) {
  db.prepare("INSERT INTO rate_snapshots (id, set_id, code, cup_per_unit, observed_at, fetched_at, source, source_ref, is_mock, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)")
    .run(uuid(1000 + i), uuid(2000 + Math.floor(i / 4)), codes[i % 4], String(300 + i) + ".50", T, T, "mock", T);
}
db.exec("COMMIT");
db.close();
'

# Asks the application for a new anonymous identity and prints ONLY the opaque cookie value (kept in shell memory).
readonly NEW_SESSION_JS='
fetch("http://127.0.0.1:3000/api/session").then((response) => {
  const cookies = response.headers.getSetCookie();
  const match = response.status === 200 && cookies.length === 1 ? /^sc_session=([A-Za-z0-9_-]{43});/.exec(cookies[0]) : null;
  if (match === null) throw new Error("the session probe did not issue the opaque identity cookie");
  process.stdout.write(match[1]);
}).catch((error) => { process.stderr.write(String(error)); process.exit(1); });
'

# Presents an EXISTING cookie (env UPGRADE_CHECK_COOKIE, by name): the application must resolve it to its stored user without
# issuing a new cookie. Prints the non-secret user id the stored digest maps to. The raw cookie must not be in the database.
readonly CHECK_SESSION_JS='
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const presented = process.env.UPGRADE_CHECK_COOKIE;
const digest = crypto.createHash("sha256").update(presented, "ascii").digest("hex");
const db = new DatabaseSync("/data/sacacuenta.sqlite", { readOnly: true });
const rows = db.prepare("SELECT user_id FROM sessions WHERE token_hash = ?").all(digest);
db.close();
if (rows.length !== 1 || typeof rows[0].user_id !== "string") throw new Error("the stored identity for the cookie is missing");
fetch("http://127.0.0.1:3000/api/session", { headers: { cookie: "sc_session=" + presented } }).then((response) => {
  if (response.status !== 200 || response.headers.getSetCookie().length !== 0) throw new Error("the existing cookie was not accepted as the same identity");
  process.stdout.write(rows[0].user_id);
}).catch((error) => { process.stderr.write(String(error)); process.exit(1); });
'

readonly HTTP_JS='
fetch("http://127.0.0.1:3000" + process.argv[1]).then(async (r) => { process.stdout.write(r.status + "\n" + await r.text()); })
  .catch((error) => { process.stderr.write(String(error)); process.exit(1); });
'

# ---- helpers ---------------------------------------------------------------------------------------------------------

register() { containers+=("$1"); }

# Runs a long-lived application container on the shared data volume. $1 = name, $2 = image.
start_app() {
  register "$1"
  docker run -d --name "$1" "${HARDENING[@]}" -e COOKIE_SECRET -e RATE_PROVIDER=manual \
    -v "${VOLUME}:/data" -v "${BACKUPS}:/backups" -v "${ROOT_DIR}/scripts:/ops:ro" "$2" >/dev/null
}

wait_ready() {
  local name=$1 deadline=$((SECONDS + 90)) response=''
  while ((SECONDS < deadline)); do
    if response=$(docker exec "$name" node -e "$HTTP_JS" /ready 2>/dev/null); then
      [[ "${response%%$'\n'*}" == 200 ]] || fail "${name} /ready answered ${response%%$'\n'*}: ${response#*$'\n'}"
      [[ "${response#*$'\n'}" == *'"migrations":true'* ]] || fail "${name} /ready does not report migrations:true: ${response#*$'\n'}"
      return 0
    fi
    [[ $(docker inspect --format '{{.State.Running}}' "$name" 2>/dev/null || true) == true ]] || {
      docker logs --tail 20 "$name" >&2 || true
      fail "${name} stopped before it was ready"
    }
    sleep 1
  done
  fail "${name} was not ready within 90 seconds"
}

# Fingerprint of the live database in a running container / of a file in a one-off container of image $2 on the same volumes.
fp_live() { docker exec "$1" node -e "$FINGERPRINT_JS" "${2:-/data/sacacuenta.sqlite}"; }
migfiles_of() { docker run --rm --entrypoint node "$1" -e "$MIGFILES_JS"; }

only() { grep "^$1 " <<<"$2" || true; }
count() { local n; n=$(grep -c "^$1 " <<<"$2" || true); printf '%s' "$n"; }

# Each line of $1 must be present, unchanged, in $2.
lines_kept() { local line; while IFS= read -r line; do [[ -z "$line" ]] || grep -Fxq -- "$line" <<<"$2" || return 1; done <<<"$1"; }

# `migration <id> <name> <checksum> <applied_at>` vs `migfile <id> <name> <checksum>`: every recorded row names a shipped file.
migrations_match_files() {
  local rows=$1 files=$2 line
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    line=${line% *} # without the trailing applied_at column
    grep -Fxq -- "migfile ${line#migration }" <<<"$files" || return 1
  done <<<"$rows"
}

# ---- 0. the two images -----------------------------------------------------------------------------------------------

printf 'P10-T04 upgrade check, prefix %s\n' "$PREFIX"
if docker image inspect "$old_tag" >/dev/null 2>&1; then
  pass "old image ${old_tag} exists locally and is used as N"
else
  command -v git >/dev/null 2>&1 && command -v tar >/dev/null 2>&1 || fail 'git and tar are needed to build the baseline image'
  git -C "$ROOT_DIR" rev-parse --verify HEAD >/dev/null 2>&1 || fail 'no committed tree to build a baseline from'
  build_dir=$(mktemp -d "${TMPDIR:-/tmp}/sacacuenta-upgrade-check.XXXXXX")
  git -C "$ROOT_DIR" archive HEAD | tar -x -C "$build_dir"
  newest=$(find "$build_dir/migrations" -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' | sort | tail -n 1)
  [[ -n "$newest" ]] || fail 'the committed tree has no migration to leave out of the baseline'
  rm -f -- "$newest"
  sha=$(git -C "$ROOT_DIR" rev-parse HEAD)
  docker build -q -t "$old_tag" --label 'org.sacacuenta.upgrade-check.baseline=true' --label "org.sacacuenta.upgrade-check.omitted-migration=$(basename "$newest")" \
    --build-arg APP_VERSION=0.0.0-baseline --build-arg "BUILD_SHA=${sha}" --build-arg "BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$build_dir" >/dev/null
  baseline_built=1
  rm -rf -- "$build_dir"
  build_dir=''
  pass "old image ${old_tag} did not exist: built a labeled baseline without migration $(basename "$newest")"
fi

migfiles_old=$(migfiles_of "$old_tag")
migfiles_new=$(migfiles_of "$new_tag")
n_old=$(count migfile "$migfiles_old")
n_new=$(count migfile "$migfiles_new")
((n_old >= 1)) || fail "image ${old_tag} ships no migrations"
((n_new > n_old)) || fail "image ${new_tag} ships ${n_new} migrations and ${old_tag} ships ${n_old}: there is no schema change to upgrade across, so this check proves nothing"
lines_kept "$migfiles_old" "$migfiles_new" || fail "the migrations of ${old_tag} are not an unchanged prefix of those of ${new_tag} (ARC-DB-3: an accepted migration is never edited)"
pass "${old_tag} ships ${n_old} migrations; ${new_tag} ships the same ${n_old} unchanged plus $((n_new - n_old)) new (ARC-DB-2, ARC-DB-3)"

docker volume create "$VOLUME" >/dev/null
docker volume create "$BACKUPS" >/dev/null
docker run --rm -u 0 --entrypoint sh -v "${BACKUPS}:/backups" "$old_tag" -c 'chown 10001:10001 /backups && chmod 700 /backups'
pass "created the data volume ${VOLUME} and the backup volume ${BACKUPS}"

# ---- 1. image N: data, identity, restart -----------------------------------------------------------------------------

app_n="${PREFIX}-n"
start_app "$app_n" "$old_tag"
wait_ready "$app_n"
pass "N (${old_tag}) is ready and reports migrations:true"

session_cookie=$(docker exec "$app_n" node -e "$NEW_SESSION_JS")
[[ -n "$session_cookie" ]] || fail 'N did not issue an identity cookie'
identity_n=$(docker exec -e UPGRADE_CHECK_COOKIE="$session_cookie" "$app_n" node -e "$CHECK_SESSION_JS")
[[ -n "$identity_n" ]] || fail 'N did not persist the identity'
docker exec "$app_n" node -e "$POPULATE_JS" /data/sacacuenta.sqlite
pass 'N created an anonymous identity (cookie kept in shell memory only) and 25 users + 40 rate snapshots'

docker restart "$app_n" >/dev/null
wait_ready "$app_n"
[[ "$(docker exec -e UPGRADE_CHECK_COOKIE="$session_cookie" "$app_n" node -e "$CHECK_SESSION_JS")" == "$identity_n" ]] || fail 'the identity cookie no longer resolves after the restart of N'
fp_n=$(fp_live "$app_n")
[[ "$(only integrity "$fp_n")" == 'integrity ok' ]] || fail 'integrity_check of the data under N is not ok'
[[ "$(count table "$fp_n")" -ge 2 ]] || fail 'N fingerprint lists no tables'
grep -Eq '^table users 2[0-9]+ ' <<<"$fp_n" || fail 'the 25 users are not in the data after the restart of N'
grep -Eq '^table rate_snapshots 40 ' <<<"$fp_n" || fail 'the 40 rate snapshots are not in the data after the restart of N'
migrations_n=$(only migration "$fp_n")
[[ "$(count migration "$fp_n")" -eq "$n_old" ]] || fail "N recorded $(count migration "$fp_n") migrations, expected ${n_old}"
migrations_match_files "$migrations_n" "$migfiles_old" || fail 'the migrations recorded under N differ from the files in the N image'
pass 'restart of N: rows, identity cookie and the recorded migrations are unchanged (ARC-DOCKER-4)'

# ---- 2. MANDATORY pre-upgrade backup ---------------------------------------------------------------------------------

backup_out=$(docker exec "$app_n" sh /ops/backup.sh --backup-dir /backups) || fail 'the pre-upgrade backup failed: the upgrade is not started'
grep -q '^integrity_check: ok$' <<<"$backup_out" || fail 'the pre-upgrade backup was not verified: the upgrade is not started'
backup_path=$(sed -n 's/^backup: //p' <<<"$backup_out")
[[ "$backup_path" == /backups/sacacuenta-*.sqlite ]] || fail "unexpected backup path: ${backup_path}"
fp_backup=$(fp_live "$app_n" "$backup_path")
[[ "$(only integrity "$fp_backup")" == 'integrity ok' ]] || fail 'integrity_check of the pre-upgrade backup is not ok'
[[ "$(only table "$fp_backup")" == "$(only table "$fp_n")" && "$(only migration "$fp_backup")" == "$migrations_n" ]] \
  || fail 'the pre-upgrade backup differs from the live data of N'
pass "mandatory pre-upgrade backup ${backup_path##*/} (online, integrity ok) equals the live data of N"

# ---- 3. image N+1 on the same volume ---------------------------------------------------------------------------------

docker rm -f "$app_n" >/dev/null
docker volume inspect "$VOLUME" >/dev/null 2>&1 || fail 'the data volume vanished when N was removed'
pass 'N was stopped and removed; the data volume was kept'

app_new="${PREFIX}-new"
start_app "$app_new" "$new_tag"
wait_ready "$app_new"
fp_up=$(fp_live "$app_new")
[[ "$(only integrity "$fp_up")" == 'integrity ok' ]] || fail 'integrity_check after the upgrade is not ok'
lines_kept "$(only table "$fp_n")" "$fp_up" || fail 'data present under N changed or disappeared after the upgrade to N+1'
pass 'N+1 sees every table of N with identical row counts and content hashes (ARC-DOCKER-4)'

migrations_up=$(only migration "$fp_up")
[[ "$(count migration "$fp_up")" -eq "$n_new" ]] || fail "after the upgrade ${new_tag} records $(count migration "$fp_up") migrations, expected ${n_new}"
lines_kept "$migrations_n" "$migrations_up" || fail 'a migration applied under N was re-applied or altered by N+1 (applied_at/checksum changed)'
migrations_match_files "$migrations_up" "$migfiles_new" || fail 'the migrations recorded after the upgrade differ from the files in the N+1 image'
ids_up=$(awk '$1=="migration"{print $2}' <<<"$migrations_up" | tr '\n' ' ')
expected_ids=$(seq 1 "$n_new" | tr '\n' ' ')
[[ "$ids_up" == "$expected_ids" ]] || fail "recorded migration ids are '${ids_up}', expected '${expected_ids}'"
pass "N+1 applied exactly the $((n_new - n_old)) missing migration(s) once; the ${n_old} earlier rows are byte-identical (ARC-DB-2)"

[[ "$(docker exec -e UPGRADE_CHECK_COOKIE="$session_cookie" "$app_new" node -e "$CHECK_SESSION_JS")" == "$identity_n" ]] \
  || fail 'the identity cookie created under N does not resolve to the same user under N+1'
pass 'the identity cookie created under N resolves to the same stored user under N+1, with no new cookie issued'

fp_pre_restart=$(fp_live "$app_new")
docker restart "$app_new" >/dev/null
wait_ready "$app_new"
fp_restart=$(fp_live "$app_new")
[[ "$(only migration "$fp_restart")" == "$migrations_up" ]] || fail 'restarting N+1 changed schema_migrations (a migration ran twice)'
[[ "$(count migration "$fp_restart")" -eq "$n_new" ]] || fail 'restarting N+1 changed the number of recorded migrations'
[[ "$(only table "$fp_restart")" == "$(only table "$fp_pre_restart")" ]] || fail 'data changed after the restart of N+1'
[[ "$(docker exec -e UPGRADE_CHECK_COOKIE="$session_cookie" "$app_new" node -e "$CHECK_SESSION_JS")" == "$identity_n" ]] || fail 'the identity cookie does not resolve after the restart of N+1'
pass 'restart of N+1 applied no migration again; data and identity are unchanged'

# ---- 4. unsafe downgrade: N against the migrated database must refuse ----------------------------------------------

docker stop "$app_new" >/dev/null
fp_before_down=$(docker run --rm --entrypoint node -v "${VOLUME}:/data" "$new_tag" -e "$FINGERPRINT_JS" /data/sacacuenta.sqlite)
down="${PREFIX}-down"
start_app "$down" "$old_tag"
deadline=$((SECONDS + 90))
while [[ $(docker inspect --format '{{.State.Running}}' "$down") == true ]]; do
  ((SECONDS < deadline)) || fail 'N kept running against the migrated database: the downgrade was not refused'
  sleep 1
done
down_code=$(docker inspect --format '{{.State.ExitCode}}' "$down")
down_logs=$(docker logs "$down" 2>&1 || true)
[[ "$down_code" != 0 ]] || fail 'N exited with status 0 against the migrated database'
grep -Fq 'is not in the migration set' <<<"$down_logs" || fail "N exited (${down_code}) but not with the migration error: ${down_logs}"
fp_after_down=$(docker run --rm --entrypoint node -v "${VOLUME}:/data" "$new_tag" -e "$FINGERPRINT_JS" /data/sacacuenta.sqlite)
[[ "$fp_after_down" == "$fp_before_down" ]] || fail 'the refused downgrade changed the database'
pass "N against the migrated database refused to start (exit ${down_code}: schema_migrations records a migration that is not in its migration set) and changed nothing"

# ---- 5. supported rollback: restore the pre-upgrade backup, run N ----------------------------------------------------

restore_out=$(docker run --rm --entrypoint sh "${HARDENING[@]}" -v "${VOLUME}:/data" -v "${BACKUPS}:/backups:ro" -v "${ROOT_DIR}/scripts:/ops:ro" \
  "$old_tag" /ops/restore.sh "$backup_path" 2>&1) || fail "restore of the pre-upgrade backup failed: ${restore_out:-no output}"
grep -q '^integrity_check: ok$' <<<"$restore_out" || fail 'the restore did not verify the restored database'
grep -q '^previous database kept as: ' <<<"$restore_out" || fail 'the restore did not keep the migrated database for analysis'
pass 'scripts/restore.sh (from N) verified and restored the pre-upgrade backup; the migrated database was kept aside'

docker rm -f "$app_new" >/dev/null
app_back="${PREFIX}-back"
start_app "$app_back" "$old_tag"
wait_ready "$app_back"
fp_back=$(fp_live "$app_back")
[[ "$(only integrity "$fp_back")" == 'integrity ok' ]] || fail 'integrity_check after the rollback is not ok'
[[ "$(only table "$fp_back")" == "$(only table "$fp_n")" ]] || fail 'the rolled-back data differ from the pre-upgrade data'
[[ "$(only migration "$fp_back")" == "$migrations_n" && "$(count migration "$fp_back")" -eq "$n_old" ]] || fail 'schema_migrations after the rollback is not the pre-upgrade one'
[[ "$(docker exec -e UPGRADE_CHECK_COOKIE="$session_cookie" "$app_back" node -e "$CHECK_SESSION_JS")" == "$identity_n" ]] || fail 'the identity cookie does not resolve after the rollback'
pass "N runs again on the restored database: ready, data and schema_migrations are the pre-upgrade ones, the identity cookie is valid"

unset session_cookie
pass 'all P10-T04 assertions passed; cleanup runs next and removes only the objects of this invocation'
printf 'RESULT: PASS (%s -> %s)\n' "$old_tag" "$new_tag"
