#!/usr/bin/env bash
# Author: Roberto Martin — www.getconnection.us
# Prove `/data` persistence, readiness, and anonymous-session continuity across replacement (ARC-DOCKER-3/4/5, ARC-ID-3/5/6/13).

set -Eeuo pipefail

readonly RUNTIME_UID='10001'
# Production mode requires COOKIE_SECRET (>= 32 bytes, CFG-X1). A visibly fake, non-secret test value is exported
# and passed to the containers BY NAME (`-e COOKIE_SECRET`), so it never appears on a command line or in this script's output.
readonly TEST_COOKIE_VALUE='test-only-not-a-secret-persistence-check-0123456789abcdef'
export COOKIE_SECRET="${TEST_COOKIE_VALUE}"
readonly PREFIX="sacacuenta-p01-t05-$(date -u +%Y%m%d%H%M%S)-$$-${RANDOM}"
readonly IMAGE="${PREFIX}:local"
readonly VOLUME="${PREFIX}-data"
readonly CONTAINER_A="${PREFIX}-a"
readonly CONTAINER_B="${PREFIX}-b"
readonly CONTAINER_LOCKED="${PREFIX}-locked"
readonly MARKER_FILE="p01-t05-marker-${PREFIX}"
readonly MARKER_VALUE="p01-t05-persisted-${PREFIX}"

bind_dir=''
session_token=''

pass() {
  printf 'PASS: %s\n' "$1"
}

fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}

verify_cleanup() {
  local leftovers=''
  leftovers+=$(docker ps -a --filter "name=${PREFIX}" --format '{{.Names}}' 2>/dev/null || true)
  leftovers+=$(docker volume ls --filter "name=${PREFIX}" --format '{{.Name}}' 2>/dev/null || true)
  docker image inspect "$IMAGE" >/dev/null 2>&1 && leftovers+="${IMAGE}"
  [[ -z "$bind_dir" || ! -e "$bind_dir" ]] || leftovers+="${bind_dir}"
  if [[ -n "$leftovers" ]]; then
    printf 'FAIL: cleanup left task-owned objects behind: %s\n' "$leftovers" >&2
    return 1
  fi
  pass 'cleanup removed every container, volume, image, and bind directory created by this invocation'
}

cleanup() {
  local status=$?
  for container in "$CONTAINER_A" "$CONTAINER_B" "$CONTAINER_LOCKED"; do
    docker rm -f "$container" >/dev/null 2>&1 || true
  done
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  if [[ -n "$bind_dir" && "$bind_dir" == /tmp/sacacuenta-p01-t05-* ]]; then
    rm -rf -- "$bind_dir"
  fi
  verify_cleanup || status=1
  exit "$status"
}
trap cleanup EXIT

http_response() {
  local container=$1
  local path=$2
  docker exec --user "${RUNTIME_UID}:${RUNTIME_UID}" "$container" node -e '
    fetch(process.argv[1]).then(async (response) => {
      process.stdout.write(`${response.status}\n${await response.text()}`);
    }).catch((error) => {
      process.stderr.write(String(error));
      process.exit(1);
    });
  ' "http://127.0.0.1:3000${path}"
}

# Obtains a new opaque token only into shell memory. It is not printed or put in a report/log.
create_session_token() {
  local container=$1
  docker exec --user "${RUNTIME_UID}:${RUNTIME_UID}" "$container" node -e '
    fetch("http://127.0.0.1:3000/api/session").then((response) => {
      const cookies = response.headers.getSetCookie();
      const match = response.status === 200 && cookies.length === 1 ? /^sc_session=([A-Za-z0-9_-]{43});/.exec(cookies[0]) : null;
      if (match === null) throw new Error("session probe did not issue the required opaque cookie");
      process.stdout.write(match[1]);
    }).catch((error) => { process.stderr.write(String(error)); process.exit(1); });
  '
}

# Prove the old cookie resolves without replacement after container recreation, maps to one persisted user id,
# and is absent from the SQLite main/WAL bytes while its digest is present. Output is only the non-secret user id.
assert_persisted_session() {
  local container=$1
  local token=$2
  docker exec --user "${RUNTIME_UID}:${RUNTIME_UID}" -e P02_T05_SESSION_TOKEN="$token" "$container" node -e '
    const crypto = require("node:crypto");
    const fs = require("node:fs");
    const { DatabaseSync } = require("node:sqlite");
    const token = process.env.P02_T05_SESSION_TOKEN;
    const digest = crypto.createHash("sha256").update(token, "ascii").digest("hex");
    const db = new DatabaseSync("/data/sacacuenta.sqlite", { readOnly: true });
    const rows = db.prepare("SELECT user_id FROM sessions WHERE token_hash = ?").all(digest);
    db.close();
    if (rows.length !== 1 || typeof rows[0].user_id !== "string") throw new Error("persisted session relation is missing");
    const bytes = Buffer.concat(["/data/sacacuenta.sqlite", "/data/sacacuenta.sqlite-wal"].filter(fs.existsSync).map((file) => fs.readFileSync(file)));
    if (bytes.includes(Buffer.from(token)) || !bytes.includes(Buffer.from(digest))) throw new Error("session token storage invariant failed");
    fetch("http://127.0.0.1:3000/api/session", { headers: { cookie: `sc_session=${token}` } }).then((response) => {
      if (response.status !== 200 || response.headers.getSetCookie().length !== 0) throw new Error("persisted cookie was not resolved as the existing session");
      process.stdout.write(rows[0].user_id);
    }).catch((error) => { process.stderr.write(String(error)); process.exit(1); });
  '
}

wait_for_http() {
  local container=$1
  local path=$2
  local deadline=$((SECONDS + 30))
  local response=''

  while (( SECONDS < deadline )); do
    if response=$(http_response "$container" "$path" 2>/dev/null); then
      printf '%s' "$response"
      return 0
    fi
    if [[ $(docker inspect --format '{{.State.Running}}' "$container" 2>/dev/null || true) != true ]]; then
      docker logs "$container" >&2 || true
      fail "${container} stopped before serving ${path}"
    fi
    sleep 1
  done

  fail "timed out after 30 seconds waiting for ${container} to serve ${path}"
}

assert_ready() {
  local label=$1
  local expected_status=$2
  local expected_data_dir=$3
  local response status body

  response=$(wait_for_http "$label" '/ready')
  status=${response%%$'\n'*}
  body=${response#*$'\n'}
  [[ "$status" == "$expected_status" ]] || fail "${label} /ready HTTP status was ${status}, expected ${expected_status}"
  printf '%s' "$body" | grep -F "\"dataDir\":${expected_data_dir}" >/dev/null \
    || fail "${label} /ready body did not contain dataDir:${expected_data_dir}: ${body}"
  pass "${label} /ready is HTTP ${expected_status} with dataDir:${expected_data_dir}"
}

command -v docker >/dev/null || fail 'Docker CLI is unavailable'
docker version >/dev/null || fail 'Docker daemon is unavailable'

repo_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd -P)
cd "$repo_root"

printf 'P01-T05 Docker persistence check prefix: %s\n' "$PREFIX"
printf 'Building fresh task image: %s\n' "$IMAGE"
docker build --no-cache -t "$IMAGE" --build-arg APP_VERSION=0.0.0-dev .
pass 'fresh task-specific image build completed'

printf 'Scenario A: named-volume persistence\n'
docker volume create "$VOLUME" >/dev/null
pass "created named volume ${VOLUME}"

docker run -d --name "$CONTAINER_A" --read-only --tmpfs /tmp \
  -e NODE_ENV=production -e PORT=3000 -e COOKIE_SECRET -e RATE_PROVIDER=manual -v "${VOLUME}:/data" "$IMAGE" >/dev/null
assert_ready "$CONTAINER_A" 200 true

runtime_uid=$(docker exec "$CONTAINER_A" id -u)
[[ "$runtime_uid" == "$RUNTIME_UID" ]] || fail "container A runs as UID ${runtime_uid}, expected ${RUNTIME_UID}"
pass "container A process runs as non-root UID ${runtime_uid}"
[[ $(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "$CONTAINER_A") == true ]] \
  || fail 'container A root filesystem is not read-only'
if docker exec --user 0 "$CONTAINER_A" sh -c 'touch /etc/p01-t05-rootfs-probe' 2>/dev/null; then
  fail 'container A root filesystem accepted a write outside /data and /tmp'
fi
pass 'container A root filesystem is read-only outside /data and /tmp (ARC-DOCKER-3)'

docker exec --user "${RUNTIME_UID}:${RUNTIME_UID}" "$CONTAINER_A" sh -c \
  'printf "%s\n" "$1" > "/data/$2"' sh "$MARKER_VALUE" "$MARKER_FILE"
marker_a=$(docker exec --user "${RUNTIME_UID}:${RUNTIME_UID}" "$CONTAINER_A" cat "/data/${MARKER_FILE}")
[[ "$marker_a" == "$MARKER_VALUE" ]] || fail 'container A marker verification failed'
marker_owner=$(docker exec "$CONTAINER_A" stat -c %u "/data/${MARKER_FILE}")
[[ "$marker_owner" == "$RUNTIME_UID" ]] || fail "marker owner UID was ${marker_owner}, expected ${RUNTIME_UID}"
pass 'container A wrote and read its unique /data marker as UID 10001'

# Record the server-side user relationship before replacing the container; only the opaque token stays in shell memory.
session_token=$(create_session_token "$CONTAINER_A")
identity_before=$(assert_persisted_session "$CONTAINER_A" "$session_token")
[[ -n "$identity_before" ]] || fail 'container A did not persist an anonymous identity'
pass 'container A created an anonymous session with hash-only SQLite persistence'

docker rm -f "$CONTAINER_A" >/dev/null
pass 'container A was removed without removing the named volume'

docker run -d --name "$CONTAINER_B" --read-only --tmpfs /tmp \
  -e NODE_ENV=production -e PORT=3000 -e COOKIE_SECRET -e RATE_PROVIDER=manual -v "${VOLUME}:/data" "$IMAGE" >/dev/null
marker_b=$(docker exec --user "${RUNTIME_UID}:${RUNTIME_UID}" "$CONTAINER_B" cat "/data/${MARKER_FILE}")
[[ "$marker_b" == "$MARKER_VALUE" ]] || fail 'container B did not retain the unique marker from container A'
pass 'container B retained the unique marker after container replacement'
assert_ready "$CONTAINER_B" 200 true

# / ARC-DOCKER-4: retained /data plus the original valid cookie resolves to the exact same server-side user.
identity_after=$(assert_persisted_session "$CONTAINER_B" "$session_token")
[[ "$identity_after" == "$identity_before" ]] || fail 'container B did not resolve the original session to the persisted anonymous user'
unset session_token
pass 'container B resolved the original anonymous session to the same persisted user after replacement (ARC-DOCKER-4)'

printf 'Scenario B: non-writable bind mount\n'
bind_dir=$(mktemp -d /tmp/sacacuenta-p01-t05-bind.XXXXXX)
chown 0:0 "$bind_dir"
chmod 0555 "$bind_dir"
pass 'created root-owned mode-0555 bind directory for the UID 10001 permission check'

docker run -d --name "$CONTAINER_LOCKED" --read-only --tmpfs /tmp \
  -e NODE_ENV=production -e PORT=3000 -e COOKIE_SECRET -e RATE_PROVIDER=manual -v "${bind_dir}:/data:rw" "$IMAGE" >/dev/null
[[ $(docker inspect --format '{{.State.Running}}' "$CONTAINER_LOCKED") == true ]] \
  || fail 'locked-bind container is not running'
if docker exec --user "${RUNTIME_UID}:${RUNTIME_UID}" "$CONTAINER_LOCKED" sh -c 'touch /data/p01-t05-write-probe' 2>/dev/null; then
  fail 'UID 10001 was able to write to the supposedly non-writable bind mount'
fi
pass 'UID 10001 cannot write to the root-owned mode-0555 bind mount at /data'
assert_ready "$CONTAINER_LOCKED" 503 false
locked_body=$(wait_for_http "$CONTAINER_LOCKED" '/ready')
printf '%s' "$locked_body" | grep -F '"config":true' >/dev/null \
  || fail "locked-bind /ready body did not show config:true, so the 503 is not attributable to /data alone: ${locked_body}"
printf '%s' "$locked_body" | grep -F '"status":"not_ready"' >/dev/null \
  || fail "locked-bind /ready body did not show status:not_ready: ${locked_body}"
[[ $(docker inspect --format '{{.State.Running}}' "$CONTAINER_LOCKED") == true ]] \
  || fail 'locked-bind container stopped after serving /ready'
pass 'application kept running; 503 is caused solely by dataDir:false (config:true, status:not_ready)'

pass 'all P01-T05 assertions passed; cleanup runs next and removes only this invocation objects'
