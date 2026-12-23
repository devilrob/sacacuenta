#!/usr/bin/env bash
# Author: Roberto Martin — www.getconnection.us
# Verify a built production image LOCALLY. Read-only for Git, the registry and the host.
#
# Usage:  bash scripts/verify-image.sh <image>        e.g.  bash scripts/verify-image.sh sacacuenta:0.0.0
# Exit:   0 only when every assertion passes; 1 when any assertion fails; 64 usage; 69 Docker unavailable.
#
# Checks (each prints PASS: / FAIL:):
#   static   every FROM of the repository Dockerfile is pinned by digest;
#   config   User is numeric 10001:10001 (never root); exposed ports are exactly 3000/tcp; a HEALTHCHECK on /health exists;
#            no ENV/ARG name looks like a secret (image config and `docker history --no-trunc`);
#   runtime  the image runs with --read-only --cap-drop ALL --security-opt no-new-privileges, a fresh named volume on /data and a
#            tmpfs on /tmp, becomes healthy and serves /ready (HTTP 200, "dataDir":true); the process is UID/GID 10001 with no
#            capabilities and no_new_privs; the root filesystem rejects writes while /data and /tmp accept them;
#   content  the final filesystem and EVERY layer of the saved image hold no `.env*`, `.git`, tests, docs, `src` tests or package
#            manager/toolchain (npm, npx, corepack, yarn, git, curl, wget, compilers);
#   canary   a synthetic canary secret, generated here and injected ONLY at runtime (as COOKIE_SECRET), is absent from the image
#            config, `docker history --no-trunc`, the final filesystem and every layer; a positive control proves the detector
#            would see it;
#   size     the image size is reported (bytes and human readable); no threshold exists in the contract, so none is applied.
#
# It creates two temporary containers (the runtime container and the static `docker create` container used for the export) and
# removes them, the anonymous volumes they own and its temp directory on exit, including on failure and on INT/TERM/HUP.
# It never pushes, tags, logs in, prunes, or touches other images/containers/volumes. No real secret is read; the only
# secret-shaped value is the synthetic canary. No external network call is made.
#
# Ownership and cleanup: the run draws a 128-bit token (or accepts one from the caller in
# SACACUENTA_VERIFY_IMAGE_TOKEN, which must not label anything yet) and labels EVERY container with it. Docker would create an UNLABELED
# anonymous volume for each VOLUME the image declares (the `docker create` of the static container used to leak one per run), so
# every declared volume path is instead mounted explicitly as an anonymous volume that carries the token as a VOLUME label; the
# volumes therefore exist only because, and are owned by, the container that was created with them. Right after each create the
# container id, its token and every volume it mounts (64-hex anonymous name, token label, a declared path) are verified and
# registered (`OWNED-CONTAINER <id>` / `OWNED-VOLUME <name>` are printed). Cleanup re-verifies the id and token of each
# container and that every volume it mounts is a token-labeled one, removes the container together with its anonymous volumes by
# exact id (`docker rm -f -v <id>`, one daemon operation; `docker volume rm`, `docker volume prune` and any name-based deletion are
# never used) and then proves, for every registered volume, that it no longer exists, and that no container or volume carrying the
# token is left. A volume that survives (for example because a foreign container attached to it) is NOT removed: it is reported as
# MANUAL INTERVENTION REQUIRED with its referencing containers and the run exits 1. `verify-image: all assertions passed` is
# printed only after that verification. Not provable from outside the daemon: that its internal release-then-remove of an
# anonymous volume is atomic against a hostile actor with daemon access (out of scope).

set -Eeuo pipefail
IFS=$'\n\t'

readonly EXPECTED_UID='10001'
readonly EXPECTED_GID='10001'
readonly EXPECTED_PORT='3000/tcp'
readonly SECRET_NAME_RE='(SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|CREDENTIAL|API_?KEY)'
# Paths that must never be in the image: dotenv files, any .git, the repository tests/docs trees, test files under src.
readonly FORBIDDEN_RE='(^|/)\.env($|\.)|(^|/)\.git($|/)|^(\./)?app/(tests|docs|\.github|fixtures)(/|$)|^(\./)?app/src/.*\.(test|spec)\.[cm]?[jt]sx?$'
readonly TOOLING_RE='^(\./)?(usr/local/bin|usr/bin|bin|usr/sbin|sbin)/(npm|npx|corepack|yarn|yarnpkg|git|curl|wget|gcc|cc|g\+\+|make|python3?)$'

failures=0
pass() { printf 'PASS: %s\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1" >&2; failures=$((failures + 1)); }
die() { printf 'verify-image: %s\n' "$1" >&2; exit "${2:-1}"; }
check() { # check <description> <command...>  (command must succeed)
  local d="$1"; shift
  if "$@"; then pass "${d}"; else fail "${d}"; fi
}

(($# == 1)) || die 'usage: bash scripts/verify-image.sh <image>' 64
readonly IMAGE="$1"
[[ -n "${IMAGE}" && "${IMAGE}" != -* ]] || die 'usage: bash scripts/verify-image.sh <image>' 64
command -v docker >/dev/null 2>&1 || die 'docker is not installed' 69
docker version >/dev/null 2>&1 || die 'the Docker daemon is not reachable' 69
docker image inspect "${IMAGE}" >/dev/null 2>&1 || die "image ${IMAGE} does not exist locally (build it first, e.g. scripts/release-build.sh)" 1

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(cd -- "${script_dir}/.." && pwd -P)"

readonly PREFIX="sacacuenta-verify-$(date -u +%Y%m%d%H%M%S)-$$-${RANDOM}"
readonly CONTAINER="${PREFIX}-run"
readonly STATIC_CONTAINER="${PREFIX}-fs"
readonly LABEL_KEY='org.sacacuenta.verify-image.token'
# 128 bits from the kernel CSPRNG unless the caller supplies one (it must not label any existing container or volume).
TOKEN="${SACACUENTA_VERIFY_IMAGE_TOKEN:-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')}"
[[ ${TOKEN} =~ ^[0-9a-f]{32}$ ]] || die 'SACACUENTA_VERIFY_IMAGE_TOKEN must be 32 lowercase hex digits' 64
readonly TOKEN
unset SACACUENTA_VERIFY_IMAGE_TOKEN
if [[ -n "$(docker ps -a -q --filter "label=${LABEL_KEY}=${TOKEN}"; docker volume ls -q --filter "label=${LABEL_KEY}=${TOKEN}")" ]]; then
  die 'Docker objects already carry this ownership token; refusing to adopt them' 1
fi
tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/${PREFIX}.XXXXXX")"
# Synthetic canary: obviously fake, long enough for COOKIE_SECRET (>= 32 bytes), unique per run, never written to the repository.
canary="SACACUENTA_CANARY_DO_NOT_SHIP_$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
export COOKIE_SECRET="${canary}"

# ---- ownership registry and cleanup -------------------------------------------------------------------------------------
owned_ids=()   # full container ids created by this run
owned_vols=()  # anonymous volume names owned by those containers (verified token label)
vol_mounts=()  # --mount arguments: one token-labeled anonymous volume for every VOLUME path the image declares
cleanup_failed=0
manual() { printf 'MANUAL INTERVENTION REQUIRED: %s\n' "$1" >&2; cleanup_failed=1; }
in_list() { local x=$1; shift; local y; for y in "$@"; do [[ ${x} == "${y}" ]] && return 0; done; return 1; }
# The token label of a container or volume (empty when absent, unlabeled or not ours).
label_of() { # label_of container|volume <ref>
  local out
  if [[ $1 == container ]]; then out="$(docker container inspect --format "{{index .Config.Labels \"${LABEL_KEY}\"}}" "$2" 2>/dev/null)" || return 0
  else out="$(docker volume inspect --format "{{index .Labels \"${LABEL_KEY}\"}}" "$2" 2>/dev/null)" || return 0; fi
  [[ ${out} == '<no value>' ]] || printf '%s' "${out}"
}
mounted_volumes() { docker container inspect --format '{{range .Mounts}}{{if eq .Type "volume"}}{{println .Name}}{{end}}{{end}}' "$1" 2>/dev/null | sed '/^$/d'; }

declared_paths="$(docker image inspect --format '{{range $k, $_ := .Config.Volumes}}{{println $k}}{{end}}' "${IMAGE}" | sed '/^$/d')"
while IFS= read -r p; do
  [[ -z ${p} ]] && continue
  [[ ${p} =~ ^/[A-Za-z0-9_./-]*$ ]] || die "the image declares a VOLUME path this script cannot mount safely: ${p}" 1
  vol_mounts+=(--mount "type=volume,target=${p},volume-label=${LABEL_KEY}=${TOKEN}")
done <<<"${declared_paths}"

# own_container <name> <docker create arguments...> : creates the container (with the token label and the labeled anonymous volumes),
# verifies and registers it and every volume it mounts, and leaves its id in $owned_id.
owned_id=''
own_container() {
  local name=$1 id v
  shift
  id="$(docker create --name "${name}" --label "${LABEL_KEY}=${TOKEN}" ${vol_mounts[@]+"${vol_mounts[@]}"} "$@")" || die "could not create the container ${name}" 1
  [[ ${id} =~ ^[0-9a-f]{64}$ ]] || die 'docker create did not return a container id' 1
  owned_ids+=("${id}")
  if [[ "$(label_of container "${id}")" != "${TOKEN}" ]]; then manual "the container ${id} does not carry this run's token after creation"; die 'ownership of the new container is not provable' 1; fi
  while IFS= read -r v; do
    [[ -z ${v} ]] && continue
    if [[ ! ${v} =~ ^[0-9a-f]{64}$ || "$(label_of volume "${v}")" != "${TOKEN}" ]]; then
      manual "the container ${id} mounts the volume ${v}, which is not a token-labeled anonymous volume created by this run; it will not be removed"
      die 'ownership of a volume of the new container is not provable' 1
    fi
    in_list "${v}" ${owned_vols[@]+"${owned_vols[@]}"} || owned_vols+=("${v}")
    printf 'OWNED-VOLUME %s (container %s)\n' "${v}" "${id}"
  done < <(mounted_volumes "${id}")
  printf 'OWNED-CONTAINER %s (%s)\n' "${id}" "${name}"
  owned_id=${id}
}

cleanup() {
  local rc=$? id v cur refs left lbl bad
  trap - EXIT
  trap '' INT TERM HUP
  set +e
  local -a ids=() cur_vols=()
  # every container of this run: the registered ids plus any that carries the token (an interrupt between create and registration)
  for id in ${owned_ids[@]+"${owned_ids[@]}"} $(docker ps -a -q --no-trunc --filter "label=${LABEL_KEY}=${TOKEN}" 2>/dev/null); do
    in_list "${id}" ${ids[@]+"${ids[@]}"} || ids+=("${id}")
  done
  for id in ${ids[@]+"${ids[@]}"}; do
    docker container inspect "${id}" >/dev/null 2>&1 || continue # already removed: its volumes are verified below
    lbl="$(label_of container "${id}")"
    if [[ ${lbl} != "${TOKEN}" ]]; then manual "the container ${id} no longer carries this run's token; left untouched"; continue; fi
    bad=0
    cur_vols=()
    while IFS= read -r v; do
      [[ -z ${v} ]] && continue
      if [[ "$(label_of volume "${v}")" == "${TOKEN}" ]]; then cur_vols+=("${v}"); in_list "${v}" ${owned_vols[@]+"${owned_vols[@]}"} || owned_vols+=("${v}")
      else bad=1; manual "the container ${id} mounts the volume ${v}, which does not carry this run's token; the container is removed WITHOUT its volumes and the volume is left untouched"; fi
    done < <(mounted_volumes "${id}")
    if ((bad == 0)); then docker rm -f -v "${id}" >/dev/null 2>&1 || manual "could not remove the container ${id} (owned by this run) with its anonymous volumes"
    else docker rm -f "${id}" >/dev/null 2>&1 || manual "could not remove the container ${id} (owned by this run)"; fi
    docker container inspect "${id}" >/dev/null 2>&1 && manual "the container ${id} still exists after its removal"
  done
  # every registered volume must be gone; one that survived is never removed here
  for v in ${owned_vols[@]+"${owned_vols[@]}"}; do
    if docker volume inspect "${v}" >/dev/null 2>&1; then
      refs="$(docker ps -a -q --no-trunc --filter "volume=${v}" 2>/dev/null | paste -sd, -)"
      manual "the anonymous volume ${v} (owned by this run) still exists after its container was removed; referenced by: ${refs:-no container}; it was left untouched (inspect it, then remove it by hand only if nothing needs it)"
    fi
  done
  left="$({ docker ps -a -q --no-trunc --filter "label=${LABEL_KEY}=${TOKEN}"; docker volume ls -q --filter "label=${LABEL_KEY}=${TOKEN}"; } 2>/dev/null | paste -sd, -)"
  [[ -z ${left} ]] || manual "Docker objects carrying this run's token are still present: ${left}"
  left="$(docker ps -a --format '{{.Names}}' --filter "name=${PREFIX}" 2>/dev/null | paste -sd, -)"
  [[ -z ${left} ]] || manual "containers named like this run are still present: ${left} (not removed: a name alone is not ownership)"
  rm -rf -- "${tmp_dir}"
  [[ ! -e ${tmp_dir} ]] || manual "the temporary directory ${tmp_dir} could not be removed"
  if ((cleanup_failed == 1)); then
    printf 'FAIL: temporary Docker resources were not verifiably removed\n' >&2
    rc=1
  else
    printf 'PASS: cleanup verified: %d container(s) and %d anonymous volume(s) of this run removed by exact id, none left (token %s)\n' "${#ids[@]}" "${#owned_vols[@]}" "${TOKEN:0:8}…"
    if ((rc == 0)); then printf 'verify-image: all assertions passed for %s\n' "${IMAGE}"; fi
  fi
  exit "${rc}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

inspect() { docker image inspect --format "$1" "${IMAGE}"; }

# ---- static: digest pinning of the repository Dockerfile ----------------------------------------------------------------
if [[ -f "${repo_root}/Dockerfile" ]]; then
  unpinned="$(awk 'toupper($1)=="FROM" && $2 !~ /@sha256:[0-9a-f]{64}$/ {print $2}' "${repo_root}/Dockerfile")"
  froms="$(awk 'toupper($1)=="FROM"' "${repo_root}/Dockerfile" | wc -l)"
  if [[ -z "${unpinned}" && "${froms}" -ge 1 ]]; then pass "Dockerfile: all ${froms} FROM lines are pinned by digest"; else fail "Dockerfile: FROM not pinned by digest: ${unpinned:-none found}"; fi
else
  fail 'Dockerfile not found next to scripts/'
fi

# ---- config: user, port, healthcheck -----------------------------------------------------------------------------------
user_cfg="$(inspect '{{.Config.User}}')"
check "image config User is ${EXPECTED_UID}:${EXPECTED_GID} (got '${user_cfg}')" test "${user_cfg}" = "${EXPECTED_UID}:${EXPECTED_GID}"
ports="$(inspect '{{range $p, $_ := .Config.ExposedPorts}}{{println $p}}{{end}}' | sed '/^$/d' | sort | paste -sd, -)"
check "exposed ports are exactly ${EXPECTED_PORT} (got '${ports}')" test "${ports}" = "${EXPECTED_PORT}"
health_test="$(inspect '{{json .Config.Healthcheck.Test}}')"
check "HEALTHCHECK is defined and probes /health (${health_test})" bash -c '[[ "$1" != null && "$1" == *"/health"* ]]' _ "${health_test}"
hc_interval="$(inspect '{{.Config.Healthcheck.Interval}}')"
check "HEALTHCHECK has an interval (${hc_interval})" bash -c '[[ "$1" != 0* && -n "$1" ]]' _ "${hc_interval}"

env_names="$(inspect '{{range .Config.Env}}{{println .}}{{end}}' | sed 's/=.*//' | sort | paste -sd' ' -)"
if printf '%s\n' "${env_names}" | grep -Eiq "${SECRET_NAME_RE}"; then fail "image config ENV has a secret-looking name: ${env_names}"; else pass "image config ENV names carry no secret (${env_names})"; fi

history_text="$(docker history --no-trunc --format '{{.CreatedBy}}' "${IMAGE}")"
printf '%s\n' "${history_text}" > "${tmp_dir}/history.txt"
if grep -Eiq "${SECRET_NAME_RE}" "${tmp_dir}/history.txt"; then fail 'docker history --no-trunc shows an ENV/ARG/command with a secret-looking name'; else pass 'docker history --no-trunc: no ENV/ARG/command with a secret-looking name'; fi
printf 'INFO: history ARG/ENV names: %s\n' "$(grep -Eo '(^|[ |])(ARG|ENV) [A-Za-z_]+|[A-Z_]+=' "${tmp_dir}/history.txt" | sed 's/^[ |]*//' | sort -u | paste -sd' ' -)"

# ---- runtime: read-only, no capabilities, no-new-privileges ------------------------------------------------------------
own_container "${CONTAINER}" \
  --read-only --cap-drop ALL --security-opt no-new-privileges \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -e COOKIE_SECRET -e RATE_PROVIDER=manual \
  "${IMAGE}"
docker start "${CONTAINER}" >/dev/null

status=''
for _ in $(seq 1 45); do
  status="$(docker inspect --format '{{.State.Health.Status}}' "${CONTAINER}" 2>/dev/null || true)"
  running="$(docker inspect --format '{{.State.Running}}' "${CONTAINER}" 2>/dev/null || echo false)"
  [[ "${status}" == healthy || "${running}" != true ]] && break
  sleep 2
done
check "container becomes healthy under --read-only --cap-drop ALL --security-opt no-new-privileges (status '${status}')" test "${status}" = healthy
if [[ "${status}" != healthy ]]; then docker logs --tail 15 "${CONTAINER}" 2>&1 | sed 's/^/  container: /' >&2 || true; fi

get() { docker exec "${CONTAINER}" node -e "fetch('http://127.0.0.1:3000$1').then(async r=>{console.log(r.status+' '+(await r.text()))},e=>{console.log('ERR '+e.message)})"; }
ready="$(get /ready 2>&1 || true)"
check "/ready answers HTTP 200 with \"dataDir\":true under --read-only (${ready})" bash -c '[[ "$1" == "200 "* && "$1" == *"\"dataDir\":true"* ]]' _ "${ready}"
printf 'INFO: /version: %s\n' "$(get /version 2>&1 || true)"

host_cfg="$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}' "${CONTAINER}")"
check "HostConfig records ReadonlyRootfs, CapDrop ALL and no-new-privileges (${host_cfg})" bash -c '[[ "$1" == true\|*ALL*\|*no-new-privileges* ]]' _ "${host_cfg}"
ids="$(docker exec "${CONTAINER}" sh -c 'echo "$(id -u):$(id -g)"' 2>&1 || true)"
check "process runs as ${EXPECTED_UID}:${EXPECTED_GID}, not root (got '${ids}')" test "${ids}" = "${EXPECTED_UID}:${EXPECTED_GID}"
pid1="$(docker exec "${CONTAINER}" sh -c 'grep -E "^(Uid|CapEff|NoNewPrivs):" /proc/1/status | tr "\t\n" "  "' 2>&1 || true)"
check "PID 1 has Uid ${EXPECTED_UID}, CapEff 0 and NoNewPrivs 1 (${pid1})" bash -c '[[ "$1" == *"Uid: 10001 10001 10001 10001"* && "$1" == *"CapEff: 0000000000000000"* && "$1" == *"NoNewPrivs: 1"* ]]' _ "${pid1}"
check 'root filesystem rejects writes (/app)' bash -c '! docker exec "$1" sh -c "touch /app/.verify-write 2>/dev/null"' _ "${CONTAINER}"
check '/data accepts writes as the runtime user (volume)' docker exec "${CONTAINER}" sh -c 'touch /data/.verify-write && rm /data/.verify-write'
check '/tmp accepts writes as the runtime user (tmpfs)' docker exec "${CONTAINER}" sh -c 'touch /tmp/.verify-write && rm /tmp/.verify-write'
data_owner="$(docker exec "${CONTAINER}" sh -c 'stat -c %u:%g /data' 2>&1 || true)"
check "/data is owned by ${EXPECTED_UID}:${EXPECTED_GID} (got '${data_owner}')" test "${data_owner}" = "${EXPECTED_UID}:${EXPECTED_GID}"

# ---- content: final filesystem and every layer ------------------------------------------------------------------------
# scan_tar <tar-or-gz> : prints forbidden paths and tooling found in the archive listing (nothing when clean).
scan_listing() { grep -Ev '^$' | sed 's#^\./##' | grep -E "${FORBIDDEN_RE}|${TOOLING_RE}" || true; }
# scan_canary <file> : succeeds (prints the file) when the canary text occurs in the file or, for archives, in any member.
has_canary() {
  local f="$1"
  if tar -tf "${f}" >/dev/null 2>&1; then tar -xOf "${f}" 2>/dev/null | grep -aqF -- "${canary}"; else grep -aqF -- "${canary}" "${f}"; fi
}

# Positive control: the detectors must see a planted canary, .env and .git in a synthetic archive (otherwise a clean result means nothing).
control="${tmp_dir}/control"
mkdir -p "${control}/app/.git" "${control}/usr/local/bin"
printf '%s\n' "${canary}" > "${control}/app/.env"
: > "${control}/app/.git/HEAD"; : > "${control}/usr/local/bin/npm"
tar -C "${control}" -cf "${tmp_dir}/control.tar" .
control_hits="$(tar -tf "${tmp_dir}/control.tar" | scan_listing | wc -l)"
if [[ "${control_hits}" -ge 3 ]] && has_canary "${tmp_dir}/control.tar"; then pass 'detector self-test: planted .env, .git, tooling and canary are detected'; else fail "detector self-test failed (hits ${control_hits}); the content checks below would be meaningless"; fi

own_container "${STATIC_CONTAINER}" "${IMAGE}"
docker export "${STATIC_CONTAINER}" > "${tmp_dir}/rootfs.tar"
fs_hits="$(tar -tf "${tmp_dir}/rootfs.tar" | scan_listing)"
if [[ -z "${fs_hits}" ]]; then pass 'final filesystem: no .env*, .git, tests, docs or tooling (npm, npx, corepack, yarn, git, curl, wget, compilers)'; else fail "final filesystem holds forbidden content: $(printf '%s' "${fs_hits}" | head -5 | paste -sd' ' -)"; fi
if has_canary "${tmp_dir}/rootfs.tar"; then fail 'canary found in the final filesystem'; else pass 'canary absent from the final filesystem'; fi

docker save "${IMAGE}" -o "${tmp_dir}/image.tar"
mkdir "${tmp_dir}/saved"
tar -xf "${tmp_dir}/image.tar" -C "${tmp_dir}/saved"
layer_count=0; layer_bad=''; canary_files=''
while IFS= read -r -d '' f; do
  if tar -tf "${f}" >/dev/null 2>&1; then
    layer_count=$((layer_count + 1))
    hits="$(tar -tf "${f}" | scan_listing | grep -Ev '^(usr/local/bin/(npm|npx|corepack|yarn|yarnpkg)|usr/local/lib/node_modules/|opt/yarn-)' || true)"
    # Base-image layers still contain the package managers the runtime stage later deletes (layers are immutable); anything else is a violation.
    [[ -z "${hits}" ]] || layer_bad="${layer_bad} $(printf '%s' "${hits}" | head -3 | paste -sd' ' -)"
  fi
  if has_canary "${f}"; then canary_files="${canary_files} ${f##*/}"; fi
done < <(find "${tmp_dir}/saved" -type f -print0)
if [[ -z "${layer_bad}" && "${layer_count}" -ge 1 ]]; then pass "all ${layer_count} saved layers: no .env*, .git, tests, docs, src tests, git/curl/wget/compilers (the base image's own package managers are deleted by the runtime stage)"; else fail "layers hold forbidden content:${layer_bad:- none scanned}"; fi
if [[ -z "${canary_files}" ]]; then pass 'canary absent from image config, manifests and every layer'; else fail "canary found in:${canary_files}"; fi
if grep -aqF -- "${canary}" "${tmp_dir}/history.txt"; then fail 'canary found in docker history --no-trunc'; else pass 'canary absent from docker history --no-trunc'; fi
if docker image inspect "${IMAGE}" | grep -aqF -- "${canary}"; then fail 'canary found in docker image inspect'; else pass 'canary absent from docker image inspect'; fi
unset canary COOKIE_SECRET

# ---- size --------------------------------------------------------------------------------------------------------------
size_bytes="$(inspect '{{.Size}}')"
printf 'INFO: image size: %s bytes (%s MiB)\n' "${size_bytes}" "$(awk -v b="${size_bytes}" 'BEGIN{printf "%.1f", b/1048576}')"
printf 'INFO: image id %s, %s/%s, created %s\n' "$(inspect '{{.Id}}')" "$(inspect '{{.Os}}')" "$(inspect '{{.Architecture}}')" "$(inspect '{{.Created}}')"

# The success line is printed by the EXIT cleanup, and only after it verified that nothing owned by this run is left.
if ((failures > 0)); then
  printf 'verify-image: %d assertion(s) FAILED for %s\n' "${failures}" "${IMAGE}" >&2
  exit 1
fi
