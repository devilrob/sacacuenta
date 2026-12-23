#!/usr/bin/env bash
# Author: Roberto Martin — www.getconnection.us
#
# Rehearse the operator runbook (docs/operations/RUNBOOK.md) end to end on a THROW-AWAY stack, with real Docker and the real
# compose.yaml (rendered by `docker compose config`, never started by Compose): deploy N, create synthetic data, take the mandatory verified backup, upgrade to N+1, INJECT A FAILURE, roll back to N
# by restoring the backup, and prove that the data are intact (ARC-DOCKER-4, ARC-DOCKER-7, ARC-DB-2, ARC-DB-3, ARC-DB-6, ARC-ID-9).
#
#   bash scripts/rollback-rehearsal.sh                              build the two images from the committed tree (see below)
#   bash scripts/rollback-rehearsal.sh <previousVersion> <candidateVersion>
#                                                                   use the existing LOCAL images sacacuenta:<previousVersion> (N,
#                                                                   the rollback target) and sacacuenta:<candidateVersion> (N+1)
#
#   Versions are the immutable tags of compose.yaml (ARC-DOCKER-7): `sacacuenta:<version>`. `latest` is refused. A tag is never
#   rebuilt, re-tagged, pushed or pulled by this script when you pass it: images given as arguments are only read.
#   Without arguments the script builds (`git archive HEAD`, i.e. the COMMITTED tree; uncommitted edits are not part of the images)
#     sacacuenta:rehearsal-<run id>-candidate   the full tree        (N+1)
#     sacacuenta:rehearsal-<run id>-previous    the same tree with the newest migration file left out (N): the build with fewer
#                                               migrations, so that the pair always has a schema change.
#   Both tags are unique to this run and are removed again at the end. The build needs network access for the pinned base image and
#   `npm ci`, as any `docker build` of this repository.
#
# What it proves (every step asserts; any failure prints FAIL:, stops with status 1 and the final line is `RESULT: FAIL`):
#   1  prerequisites, compose configuration (version required, no `latest`, ads off, no host port), image identity (image ID recorded)
#   2  scripts/verify-image.sh passes for both images, and each invocation is proven to have removed its own containers and anonymous volumes
#   3  N is deployed (one exact-name `docker create` from the rendered compose.yaml): /health, /ready (all checks true), /version (equals the image's APP_VERSION), /api/ads = 404
#   4  synthetic data: an anonymous identity cookie (kept in shell memory only), 25 users, 40 rate snapshots; restart keeps them
#   5  MANDATORY pre-upgrade backup (scripts/backup.sh, online): integrity ok, mode 0600 in a 0700 directory, equal to the live data
#   6  upgrade to N+1 (the verified container of N is replaced by id): new image ID, /version, data and cookie intact, missing migrations applied once; new data written
#   7  FAILURE INJECTION: N+1 is stopped, its database file is overwritten with synthetic garbage, N+1 is started again: it must
#      NOT become ready (/ready 503, "database":false) although the container runs
#   8  ROLLBACK: the stack is removed (volume kept), scripts/restore.sh (run from N) restores the verified backup, N is deployed
#      deployed again the same way: image ID of N, /version of N, /ready 200, integrity ok, every table's row count and SHA-256, the
#      recorded migrations and the identity cookie are exactly the pre-upgrade ones, the post-upgrade data are gone, the damaged
#      database is kept aside as sacacuenta.sqlite.pre-restore-*, a restart changes nothing, ads are still off
#   9  cleanup removes only the objects of this run and verifies that none is left
# A healthy container is never enough: the rollback passes only when the data fingerprints equal the pre-upgrade ones.
#
# Isolation and ownership: the run draws a 128-bit random token from /dev/urandom and keeps it in memory; the project
# name carries a suffix derived from it, and EVERY Docker object this script creates (the two anchor containers and their anonymous volumes, network, one-off ops
# containers, the application container and, in build mode, the two images) carries the label org.sacacuenta.rollback-rehearsal.token=<token>.
# The objects of scripts/verify-image.sh (two containers and their anonymous volumes per invocation) are created and removed by THAT script
# under its own label org.sacacuenta.verify-image.token=<token of the invocation> (a fresh token per invocation, handed over in
# SACACUENTA_VERIFY_IMAGE_TOKEN); this script never removes them: it proves that the objects the script reported are gone and that nothing
# carries the token, and a leftover is MANUAL INTERVENTION REQUIRED (exit 1, never RESULT: PASS). Short-lived `docker run --rm` containers
# (configuration mapper, migration listing) and their auto-removed anonymous volumes are the daemon's own --rm cleanup; the rehearsal evidence compares exact object ids before and after.
# Source configuration: Compose DROPS unused top-level networks and volumes from `docker compose config`, so the rendered
# JSON alone can never show them. The same mapper therefore also validates `docker compose config --no-interpolate` (the merged source,
# all declarations kept) for BOTH versions, before the first image is built (build mode: the Dockerfile's pinned node base image runs
# the mapper) or, in argument mode, before anything is created; a source Compose cannot render that way is refused.
# Rendered configuration: EVERY top-level network and volume declaration of the rendered compose.yaml, referenced or not,
# and every nested property (driver, driver_opts, labels, ipam, internal, attachable ...), is validated for BOTH versions before any network,
# volume or container is created (in build mode the two images exist already: they are token-labeled and removed at the end). The only accepted
# declarations are the external default network and the one external data volume; anything else is refused, never ignored. After creation the
# network and volumes are inspected and must be the plain objects those declarations describe.
# Before anything is created it REFUSES (exit 1, nothing touched) when a container, volume, network or image tag that it would use or that
# Compose would adopt already exists: a random name alone is never trusted. The volumes and the network are created by the script and declared
# `external` in the generated override, so Compose never creates, adopts or removes them. After each creation the object is inspected and
# its token verified; only then is it registered for cleanup, and it is re-verified (identity and token) immediately before it is removed,
# by exact object identity. A resource whose ownership cannot be proven is left untouched and reported as MANUAL INTERVENTION REQUIRED
# (exit 1, never RESULT: PASS). No prune, no wildcard removal, no `docker volume rm` at all (see Volume lifecycle), no removal of an image by an unverified tag, and
# `docker compose down --volumes` is never used. EXIT, INT, TERM and HUP run the same single-shot cleanup; after SIGKILL or a power loss
# the labeled objects remain and must be inspected by hand (docker ps -a / volume ls / network ls --filter label=<key>); nothing deletes
# leftovers automatically.
# Volume lifecycle: Docker removes a volume only by NAME, so a check followed by `docker volume rm <name>` could delete a
# replacement that is not ours. This script therefore never runs `docker volume rm`. The data volume and the backup volume are ANONYMOUS
# volumes (random 64-hex names, labeled with the run token) created together with, and owned by, two never-started anchor containers
# (`<project>-anchor-data`, `<project>-anchor-backups`, labeled with the token). While an anchor exists nobody can remove the volume it
# owns ("volume is in use"), so it cannot be replaced; other containers only MOUNT it by name. At the end the other containers are removed
# by id, then each anchor with `docker rm -v <anchor id>` after its token and its volume's token are re-verified: the daemon removes the
# volume together with the container it belongs to. A volume that is still referenced by another container, or whose anchor vanished,
# stays where it is and is reported as MANUAL INTERVENTION REQUIRED (exit 1, never RESULT: PASS); the script then deletes nothing more.
# Not provable from outside the daemon: that its internal release-then-remove of the anonymous volume is atomic against a hostile actor.
# Container lifecycle: Compose is used ONLY to render compose.yaml (`docker compose config`, read-only). The application
# container is created by ONE `docker create --name <project>-app-1 ...` whose arguments are derived mechanically from the rendered
# configuration (any setting the mapper does not know makes the run fail closed); the Docker daemon refuses the create atomically when
# that exact name exists, and the script never adopts, renames, stops, starts, restarts or removes a container it did not create:
# every start, stop, restart and removal addresses the exact 64-hex id returned by that create, after its token is verified. No Compose
# verb that can recreate, stop or remove a container (`up`, `stop`, `restart`, `down`, `rm`) is ever run. A foreign container of the
# project that is not this run's is reported and makes the run fail (exit 1, never RESULT: PASS); it is never touched.
# Remaining limits: volumes are removed by name after a name+CreatedAt+token check (Docker has no id-addressed volume removal), and the
# token is a label visible in `docker inspect`, so anyone with unrestricted access to the Docker daemon is out of scope.
# The script never publishes a host port (a generated override removes the port mapping of compose.yaml), never touches another volume,
# and uses synthetic data and a visibly fake COOKIE_SECRET.
#
# Needs bash, docker with the compose plugin, awk, sed, od, sha256sum and (when building) git and tar on the host; the containers only need what
# the image has (node, /bin/sh). Exit status: 0 every assertion passed, 1 a check failed, 2 usage.

set -Eeuo pipefail

readonly RUNTIME_UID='10001'
# Visibly fake, non-secret value, passed to compose BY NAME through the environment and never printed.
readonly TEST_COOKIE_VALUE='test-only-not-a-secret-rollback-rehearsal-0123456789abcdef'
export COOKIE_SECRET="${TEST_COOKIE_VALUE}"
export RATE_PROVIDER='manual'
readonly LABEL_KEY='org.sacacuenta.rollback-rehearsal.token'
# Images use a different key: a container inherits the labels of its image, which must never count as proof of container ownership.
readonly IMAGE_LABEL_KEY='org.sacacuenta.rollback-rehearsal.image-token'
# 128 bits from the kernel CSPRNG, kept in memory (it is also the value of the ownership label on the objects this run creates).
TOKEN="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
[[ $TOKEN =~ ^[0-9a-f]{32}$ ]] || { printf 'FAIL: could not draw a 128-bit run token\n' >&2; exit 1; }
readonly TOKEN
readonly SUFFIX="$(printf '%s' "$TOKEN" | sha256sum | cut -c1-20)"
readonly RUN_ID="$(date -u +%Y%m%d%H%M%S)-${SUFFIX}"
readonly PROJECT="sacacuenta-rr-${RUN_ID}"
# The two volumes are anonymous (named by the daemon) and owned by the anchors; their names are known only after the anchors exist.
BACKUPS=''
DATA_VOLUME=''
readonly VALIDATION_VOLUME="${PROJECT}-validation-only"
readonly NETWORK="${PROJECT}_default"
readonly ROOT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
readonly HARDENING=(--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges)
readonly VERSION_RE='^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$'

prev_version=''
cand_version=''
work_dir=''
override_file=''
CURRENT_VERSION=''
# Registered ONLY after creation and token verification: "name|CreatedAt" (volumes), "id|name" (networks), "id|tag" (images).
reg_anchors=()
anchor_ids=()
reg_networks=()
reg_images=()
verify_tokens=() # one per scripts/verify-image.sh invocation: the token its containers and anonymous volumes carry
preflight_done=0
cleanup_started=0
cleanup_failed=0

pass() { printf 'PASS: %s\n' "$1"; }
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  exit 1
}
manual() {
  printf 'MANUAL INTERVENTION REQUIRED: %s\n' "$1" >&2
  cleanup_failed=1
}
usage() {
  printf 'usage: bash scripts/rollback-rehearsal.sh [<previousVersion> <candidateVersion>]\n' >&2
  exit 2
}

# ---- compose and one-off container helpers ---------------------------------------------------------------------------------

# Compose is used ONLY to render the configuration (`compose config`): it never creates, starts, stops or removes anything here.
# Every call names this run's project and the generated override; the version in force is CURRENT_VERSION.
compose() {
  SACACUENTA_VERSION="${CURRENT_VERSION}" docker compose -p "${PROJECT}" -f "${ROOT_DIR}/compose.yaml" -f "${override_file}" "$@"
}
# The application container is ALWAYS addressed by the exact id that `docker create` returned for it, never by a lookup of the project.
APP_ID=''
APP_NAME="${PROJECT}-app-1"
app_id() { printf '%s' "$APP_ID"; }

# The token label of an object (empty when the object is absent or unlabeled). $1 = container|volume|network|image, $2 = reference.
label_of() {
  local out
  case $1 in
    image) out=$(docker image inspect --format "{{index .Config.Labels \"${IMAGE_LABEL_KEY}\"}}" "$2" 2>/dev/null) || return 0 ;;
    container) out=$(docker container inspect --format "{{index .Config.Labels \"${LABEL_KEY}\"}}" "$2" 2>/dev/null) || return 0 ;;
    *) out=$(docker "$1" inspect --format "{{index .Labels \"${LABEL_KEY}\"}}" "$2" 2>/dev/null) || return 0 ;;
  esac
  [[ $out == '<no value>' ]] || printf '%s' "$out"
}

# Every container of this run's Compose project must carry this run's token; one that does not is never touched.
assert_owned_containers() {
  local id bad=0
  while IFS= read -r id; do
    [[ -n $id ]] || continue
    if [[ "$(label_of container "$id")" != "$TOKEN" ]]; then
      manual "container ${id} belongs to the Compose project ${PROJECT} but does not carry this run's ownership token; it was not modified or removed"
      bad=1
    fi
  done < <(docker ps -a -q --no-trunc --filter "label=com.docker.compose.project=${PROJECT}")
  ((bad == 0)) || fail 'a container of the rehearsal project is not owned by this run (name collision); failing closed'
}

# Maps the RENDERED compose.yaml (stdin, JSON) onto `docker create` arguments. It runs inside the image being deployed (which ships
# node), without network. It knows exactly the settings compose.yaml uses; any other key, value or shape makes it exit 1, so no setting is
# silently omitted. Output lines: `IMAGE<TAB>ref`, `ARG<TAB>value` (a create argument) and `ENV<TAB>KEY=value`.
readonly MAP_JS='
const bad = (m) => { process.stderr.write("unsupported compose configuration: " + m + "\n"); process.exit(1); };
const only = (o, keys, what) => { for (const k of Object.keys(o)) if (!keys.includes(k)) bad(what + " has the setting " + k); };
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
let raw = "";
process.stdin.on("data", (d) => { raw += d; }).on("end", () => {
  const c = JSON.parse(raw);
  only(c, ["name", "networks", "services", "volumes"], "the project");
  if (!isObj(c.services) || Object.keys(c.services).join() !== "app") bad("the services are not exactly {app}");
  const s = c.services.app;
  only(s, ["restart", "command", "entrypoint", "environment", "image", "labels", "networks", "read_only", "tmpfs", "volumes", "build", "ports"], "the service app");
  if (s.command != null || s.entrypoint != null) bad("command/entrypoint overrides");
  if (s.build != null) {
    if (!isObj(s.build)) bad("build");
    only(s.build, ["context", "dockerfile", "args"], "the build section");
    if (s.build.args != null) { if (!isObj(s.build.args)) bad("build args"); only(s.build.args, ["APP_VERSION", "BUILD_SHA", "BUILD_TIME"], "the build args"); }
  }
  if (s.ports != null && (!Array.isArray(s.ports) || s.ports.length !== 0)) bad("a published port");
  if (typeof s.image !== "string" || s.image === "") bad("image");
  const out = [];
  const arg = (...a) => { for (const v of a) { if (/[\n\t]/.test(v)) bad("a value with a tab or newline"); out.push("ARG\t" + v); } };
  if (typeof s.restart !== "string") bad("restart"); arg("--restart", s.restart);
  if (s.read_only !== true) bad("read_only is not true"); arg("--read-only");
  if (!Array.isArray(s.tmpfs) || s.tmpfs.some((t) => typeof t !== "string")) bad("tmpfs"); for (const t of s.tmpfs) arg("--tmpfs", t);
  if (!isObj(s.labels)) bad("labels"); for (const [k, v] of Object.entries(s.labels)) arg("--label", k + "=" + v);
  if (!Array.isArray(s.volumes) || s.volumes.length < 1) bad("volumes");
  // EVERY top-level volume and network declaration is validated, referenced or not: the rehearsal creates exactly the objects it maps
  // (the data volume and the default network, both external) and nothing else, so an additional declaration (a driver, driver_opts,
  // labels, ipam, internal, attachable, ... on a used OR an unused one) can only be refused, never silently dropped.
  const vols = c.volumes === undefined ? {} : c.volumes;
  if (!isObj(vols)) bad("the top-level volumes are not a mapping");
  const used = [];
  for (const v of s.volumes) {
    only(v, ["type", "source", "target", "volume"], "a volume mount");
    if (v.type !== "volume" || typeof v.source !== "string" || typeof v.target !== "string" || !isObj(v.volume) || Object.keys(v.volume).length) bad("a volume mount that is not a plain named volume");
    used.push(v.source);
    const top = vols[v.source];
    if (!isObj(top) || top.external !== true || typeof top.name !== "string") bad("the volume " + v.source + " is not external");
    if (/:/.test(top.name + v.target)) bad("a volume name or target with a colon"); arg("--volume", top.name + ":" + v.target + ":rw");
  }
  for (const [k, top] of Object.entries(vols)) {
    if (!used.includes(k)) bad("the top-level volume " + k + " is declared but not mounted by the service (an unused declaration is not created by the rehearsal and is refused)");
    if (!isObj(top)) bad("the volume " + k + " is not a mapping");
    only(top, ["name", "external"], "the volume " + k + " (driver, driver_opts, labels and every other property are not applied by the rehearsal)");
    if (top.external !== true || typeof top.name !== "string" || top.name === "") bad("the volume " + k + " is not external with a name");
  }
  if (!isObj(s.networks) || Object.keys(s.networks).join() !== "default" || s.networks.default !== null) bad("networks are not exactly {default}");
  const nets = c.networks === undefined ? {} : c.networks;
  if (!isObj(nets) || Object.keys(nets).join() !== "default") bad("the top-level networks are not exactly {default} (found: " + (isObj(nets) ? Object.keys(nets).join(",") || "none" : "not a mapping") + "); an unused or additional declaration is not created by the rehearsal and is refused");
  const n = nets.default;
  if (!isObj(n) || n.external !== true || typeof n.name !== "string" || n.name === "") bad("the default network is not external with a name");
  only(n, ["name", "ipam", "external"], "the default network (driver, driver_opts, labels, internal, attachable, enable_ipv6 and every other property are not applied by the rehearsal)");
  if (n.ipam !== undefined && !(isObj(n.ipam) && Object.keys(n.ipam).length === 0)) bad("the network has an ipam configuration (driver, config, options, subnet, gateway, ip range ...) that the rehearsal does not apply");
  arg("--network", n.name, "--network-alias", "app");
  if (!isObj(s.environment)) bad("environment");
  for (const [k, v] of Object.entries(s.environment)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(k) || typeof v !== "string" || /[\n\t]/.test(v)) bad("the environment variable " + k);
    out.push("ENV\t" + k + "=" + v);
  }
  out.push("IMAGE\t" + s.image);
  process.stdout.write(out.join("\n") + "\n");
});
'

# Every container of this run's project must carry this run's token; a foreign one is never touched, it only fails the run.
assert_owned_containers() {
  local id bad=0
  while IFS= read -r id; do
    [[ -n $id ]] || continue
    if [[ "$(label_of container "$id")" != "$TOKEN" ]]; then
      manual "container ${id} belongs to the Compose project ${PROJECT} but does not carry this run's ownership token; it was not modified or removed"
      bad=1
    fi
  done < <(docker ps -a -q --no-trunc --filter "label=com.docker.compose.project=${PROJECT}")
  ((bad == 0)) || fail 'a container of the rehearsal project is not owned by this run (name collision); failing closed'
}
# Renders the configuration of the version in force (read-only) and maps it, inside the given image (no network). Used both to VALIDATE
# the whole rendered configuration before any network, volume or container exists and to create the application container.
map_config() { # map_config <image> [source]
  local json
  # `source`: Compose DROPS unused top-level networks and volumes (and other unused resources) from the normal rendering,
  # so a mapper that only sees that output never sees them. `--no-interpolate` keeps every declaration of the merged source files
  # (anchors, merges, extends and the generated override already resolved by Compose itself, not by a parser of ours); the mapper then
  # applies the SAME checks to that source rendering. Values stay uninterpolated, which is irrelevant: the checks are about keys and shapes.
  if [[ ${2:-} == source ]]; then
    json=$(compose config --format json --no-interpolate) || return 1
  else
    json=$(compose config --format json) || return 1
  fi
  # `--tmpfs /data`: the application image declares VOLUME /data, which Docker would turn into an anonymous volume for this one-off
  # container; a tmpfs on that path creates no volume at all (only the --rm container itself exists, for the duration of the mapping).
  docker run --rm -i --network none --label "${LABEL_KEY}=${TOKEN}" "${HARDENING[@]}" --tmpfs /data --entrypoint node "$1" -e "$MAP_JS" <<<"$json"
}
# Validates the SOURCE declarations (unused ones included) for both versions, before anything persistent exists. $1 = image that runs the
# mapper (it only needs node); with several images, $1 serves the previous version and $2 the candidate.
validate_source() { # validate_source <image for previous> [<image for candidate>]
  local v image
  for v in "$prev_version" "$cand_version"; do
    image=$1
    [[ $v != "$cand_version" || -z ${2:-} ]] || image=$2
    CURRENT_VERSION="$v"
    map_config "$image" source >/dev/null \
      || fail "the SOURCE compose configuration (unused network and volume declarations included) for ${v} uses a declaration or setting the rehearsal does not map (see the message above); nothing was created; failing closed"
  done
  CURRENT_VERSION="$prev_version"
}
# Creates the application container with ONE exact-name `docker create` (the daemon refuses when the name exists) and records its id.
create_app() {
  local out kind val image='' id envfile
  local -a args=() env=()
  out=$(map_config "sacacuenta:${CURRENT_VERSION}") || fail 'the rendered compose.yaml uses a setting the rehearsal does not map; failing closed'
  while IFS=$'\t' read -r kind val; do
    case $kind in
      IMAGE) image=$val ;;
      ARG) args+=("$val") ;;
      ENV) env+=("$val") ;;
      '') ;;
      *) fail 'unexpected output of the configuration mapper' ;;
    esac
  done <<<"$out"
  [[ $image == "sacacuenta:${CURRENT_VERSION}" ]] || fail "the rendered image is ${image}, expected sacacuenta:${CURRENT_VERSION}"
  envfile="${work_dir}/app.env"
  (umask 077 && printf '%s\n' "${env[@]}" >"$envfile")
  assert_owned_containers
  id=$(docker create --name "$APP_NAME" --env-file "$envfile" --label "com.docker.compose.project=${PROJECT}" --label 'com.docker.compose.service=app' \
    --network-alias "$APP_NAME" "${args[@]}" "$image") \
    || fail "docker create failed for ${APP_NAME} (a container of that name may already exist; it was not modified, renamed or removed)"
  [[ $id =~ ^[0-9a-f]{64}$ ]] || fail 'docker create did not return a container id'
  APP_ID=$id
  if [[ "$(label_of container "$APP_ID")" != "$TOKEN" ]]; then
    manual "the container ${APP_ID} does not carry this run's ownership token after creation; it was not started or removed"
    fail 'the new application container is not provably owned by this run; failing closed'
  fi
  verify_app_config "$image"
  assert_owned_containers
}
# The created container must equal the rendered configuration in every behavior the rehearsal relies on.
verify_app_config() { # verify_app_config <image ref>
  local want got
  want=$(docker image inspect --format '{{.Id}}' "$1")
  [[ "$(docker inspect --format '{{.Image}}' "$APP_ID")" == "$want" ]] || fail 'the application container does not use the expected image id'
  got=$(docker inspect --format '{{.Name}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.RestartPolicy.Name}}|{{.HostConfig.Privileged}}|{{len .HostConfig.CapAdd}}|{{len .HostConfig.CapDrop}}|{{len .HostConfig.SecurityOpt}}|{{len .HostConfig.PortBindings}}|{{.HostConfig.NetworkMode}}|{{len .Mounts}}|{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}}:{{.RW}}{{end}}|{{range $k, $v := .HostConfig.Tmpfs}}{{$k}}{{end}}' "$APP_ID")
  [[ $got == "/${APP_NAME}|true|unless-stopped|false|0|0|0|0|${NETWORK}|1|volume:${DATA_VOLUME}:/data:true|/tmp" ]] \
    || fail "the application container differs from the rendered compose.yaml: ${got}"
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$APP_ID" | grep -Fxq 'ADS_ENABLED=false' || fail 'the application container does not have ADS_ENABLED=false'
  [[ "$(docker inspect --format '{{range (index .NetworkSettings.Networks "'"${NETWORK}"'").Aliases}}{{.}} {{end}}' "$APP_ID" 2>/dev/null)" == *'app '* ]] \
    || fail 'the application container is not on the run network with the alias app'
}
# Every operation on the application container: the id recorded at creation, its token verified, no foreign project container present.
app_op() { # app_op start|stop|restart|remove
  local op=$1
  [[ $APP_ID =~ ^[0-9a-f]{64}$ && "$(label_of container "$APP_ID")" == "$TOKEN" ]] \
    || fail "the application container ${APP_ID:-<none>} is not provably owned by this run (it vanished or was replaced); failing closed"
  assert_owned_containers
  case $op in
    remove)
      docker rm -f "$APP_ID" >/dev/null 2>&1 || fail "could not remove the container ${APP_ID} (owned by this run)"
      APP_ID=''
      ;;
    *) docker "$op" "$APP_ID" >/dev/null 2>&1 || fail "docker ${op} failed for the application container ${APP_ID}" ;;
  esac
}
# (Re)deploys the version in force: the previous container of this run, if any, is removed by id; then ONE exact-name create and a start.
deploy_app() {
  [[ -z $APP_ID ]] || app_op remove
  create_app
  app_op start
}

# Creates a never-started anchor container (token label, exact name) together with an anonymous volume labeled with the token, verifies
# both, registers them by container id and volume name and returns the volume name in $anchor_volume.
anchor_volume=''
own_anchor() { # own_anchor <role> <target path inside the container>
  local role=$1 target=$2 id vol vols='' p
  local -a margs=(--mount "type=volume,target=${target},volume-label=${LABEL_KEY}=${TOKEN}")
  # The image may declare VOLUMEs of its own; Docker would create an UNLABELED anonymous volume for each at create time, so every other
  # declared path gets a token-labeled anonymous volume as well and all of them are owned by, and removed with, this anchor.
  for p in $(docker image inspect --format '{{range $k, $v := .Config.Volumes}}{{$k}} {{end}}' "$prev_image"); do
    [[ $p == "$target" ]] || margs+=(--mount "type=volume,target=${p},volume-label=${LABEL_KEY}=${TOKEN}")
  done
  id=$(docker create --name "${PROJECT}-anchor-${role}" --label "${LABEL_KEY}=${TOKEN}" "${margs[@]}" --entrypoint true "$prev_image") \
    || fail "could not create the anchor ${PROJECT}-anchor-${role} (a container of that name may exist; it was not modified)"
  [[ $id =~ ^[0-9a-f]{64}$ ]] || fail 'docker create did not return an anchor container id'
  anchor_ids+=("$id")
  vols=$(docker inspect --format '{{range .Mounts}}{{.Name}} {{end}}' "$id")
  vol=$(docker inspect --format "{{range .Mounts}}{{if eq .Destination \"${target}\"}}{{.Name}}{{end}}{{end}}" "$id")
  if [[ ! $vol =~ ^[0-9a-f]{64}$ || "$(label_of container "$id")" != "$TOKEN" ]]; then
    manual "the anchor ${id} or its volume ${vol:-<none>} does not carry this run's ownership token; nothing was removed"
    fail "the ${role} anchor is not provably owned by this run; failing closed"
  fi
  for p in $vols; do
    if [[ ! $p =~ ^[0-9a-f]{64}$ || "$(label_of volume "$p")" != "$TOKEN" ]]; then
      manual "the volume ${p} of the anchor ${id} does not carry this run's ownership token; nothing was removed"
      fail "the ${role} anchor does not own only token-labeled anonymous volumes; failing closed"
    fi
    # the rendered volume declaration has no property beyond name/external: the created volume must be a plain local one without options
    if [[ "$(docker volume inspect --format '{{.Driver}}|{{len .Options}}' "$p")" != 'local|0' ]]; then
      manual "the volume ${p} of the anchor ${id} is not a plain local volume without driver options (it carries this run's token and is cleaned up with its anchor)"
      fail "the ${role} anchor volume is not the plain local volume the rendered configuration declares"
    fi
  done
  reg_anchors+=("${id}|${vols% }")
  anchor_volume=$vol
}
own_network() { # own_network <name>
  local name=$1 id
  id=$(docker network create --label "${LABEL_KEY}=${TOKEN}" "$name") || fail "could not create the network ${name}"
  if [[ ! $id =~ ^[0-9a-f]{64}$ || "$(label_of network "$id")" != "$TOKEN" ]]; then
    manual "the network ${name} (${id}) does not carry this run's ownership token; it was not modified or removed"
    fail "the network ${name} is not owned by this run; failing closed"
  fi
  reg_networks+=("${id}|${name}")
  # the rendered declaration of this network has no property beyond name/external (validated by the mapper), so the created object must be
  # exactly a default bridge network with the token as its only label and no options, IPAM options, internal/attachable/IPv6 settings
  local got
  got=$(docker network inspect --format '{{.Driver}}|{{.Internal}}|{{.Attachable}}|{{.EnableIPv6}}|{{len .Options}}|{{len .Labels}}|{{.IPAM.Driver}}|{{len .IPAM.Options}}' "$id") || fail "could not inspect the network ${name}"
  [[ $got == 'bridge|false|false|false|0|1|default|0' ]] || fail "the created network ${name} is not the plain network the rendered configuration declares: ${got}"
}
# Builds an image carrying the run token, then verifies identity and token before registering it.
build_owned() { # build_owned <tag> <docker build args...>
  local tag=$1 id
  shift
  docker build -q -t "$tag" --label "${IMAGE_LABEL_KEY}=${TOKEN}" "$@" >/dev/null || fail "docker build failed for ${tag}"
  id=$(docker image inspect --format '{{.Id}}' "$tag")
  if [[ "$(label_of image "$tag")" != "$TOKEN" ]]; then
    manual "the image ${tag} (${id}) does not carry this run's ownership token; it was not modified or removed"
    fail "the image ${tag} is not owned by this run; failing closed"
  fi
  reg_images+=("${id}|${tag}")
}

# One-off container for the ops scripts. $1 = image, then the docker run arguments after the standard mounts are fixed here:
# the data volume of THIS run, the backup volume of THIS run (read-only unless $RW_BACKUPS=1) and the repository scripts, read-only.
oneoff_n=0
ops_run() { # ops_run <image> <entrypoint> <command...>
  local image=$1 entrypoint=$2 name mode=ro
  shift 2
  [[ "${RW_BACKUPS:-0}" == 1 ]] && mode=rw
  oneoff_n=$((oneoff_n + 1))
  name="${PROJECT}-ops-${oneoff_n}"
  docker run --rm --name "$name" --label "${LABEL_KEY}=${TOKEN}" --entrypoint "$entrypoint" "${HARDENING[@]}" -v "${DATA_VOLUME}:/data" \
    -v "${BACKUPS}:/backups:${mode}" -v "${ROOT_DIR}/scripts:/ops:ro" "$image" "$@"
}

# ---- pre-check: refuse anything that exists already ----------------------------------------------------------------------

# Nothing the run would create, adopt or overwrite may exist: containers of the project (by label and by name), the project's
# volumes, network and the image tags of build mode. Fails closed BEFORE any object is created; nothing is modified or removed.
preflight() {
  local found='' x name
  x=$(docker ps -a --format '{{.Names}}' --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null || true); [[ -z $x ]] || found+=" containers(project label): ${x//$'\n'/,}"
  x=$(docker ps -a --format '{{.Names}}' --filter "name=${PROJECT}" 2>/dev/null || true); [[ -z $x ]] || found+=" containers(name): ${x//$'\n'/,}"
  x=$(docker volume ls -q --filter "name=${PROJECT}" 2>/dev/null || true); [[ -z $x ]] || found+=" volumes: ${x//$'\n'/,}"
  x=$(docker network ls --format '{{.Name}}' --filter "name=${PROJECT}" 2>/dev/null || true); [[ -z $x ]] || found+=" networks: ${x//$'\n'/,}"
  ! docker network inspect "$NETWORK" >/dev/null 2>&1 || found+=" network ${NETWORK}"
  if ((build_mode == 1)); then
    for name in "$prev_image" "$cand_image"; do
      ! docker image inspect "$name" >/dev/null 2>&1 || found+=" image ${name}"
    done
  fi
  if [[ -n $found ]]; then
    printf 'REFUSED: Docker resources that this run would create, adopt or overwrite already exist; nothing was created, modified or removed:%s\n' "$found" >&2
    exit 1
  fi
  preflight_done=1
  pass "pre-check: no container, volume, network or image tag of project ${PROJECT} exists (nothing will be adopted or overwritten)"
}

# ---- cleanup: only verified, registered objects; everything else is reported and left alone -------------------------------

cleanup() {
  local status=$?
  trap - EXIT
  trap '' INT TERM HUP
  if ((cleanup_started == 1)); then exit "$status"; fi
  cleanup_started=1
  local id entry name created tag v ok
  if ((preflight_done == 1)); then
    # 1. containers carrying this run's token (the application container and one-off ops containers), by exact id after re-verification;
    #    the anchors are handled in step 3, after everything that mounts their volumes is gone
    while IFS= read -r id; do
      [[ -n $id ]] || continue
      case " ${anchor_ids[*]-} " in *" $id "*) continue ;; esac
      if [[ "$(label_of container "$id")" == "$TOKEN" ]]; then
        docker rm -f "$id" >/dev/null 2>&1 || manual "could not remove the container ${id} (owned by this run)"
      else
        manual "container ${id} lost its ownership token; left untouched"
      fi
    done < <(docker ps -a -q --no-trunc --filter "label=${LABEL_KEY}=${TOKEN}" 2>/dev/null || true)
    # a container of the project that does not carry the token is never removed
    while IFS= read -r id; do
      [[ -n $id ]] || continue
      manual "container ${id} of the Compose project ${PROJECT} is not owned by this run; left untouched"
    done < <(docker ps -a -q --no-trunc --filter "label=com.docker.compose.project=${PROJECT}" 2>/dev/null || true)
    # 2. networks, by recorded id
    for entry in "${reg_networks[@]}"; do
      id=${entry%%|*}
      name=${entry#*|}
      if docker network inspect "$id" >/dev/null 2>&1; then
        if [[ "$(docker network inspect --format '{{.Id}}' "$id" 2>/dev/null)" == "$id" && "$(label_of network "$id")" == "$TOKEN" ]]; then
          docker network rm "$id" >/dev/null 2>&1 || manual "could not remove the network ${name} (${id}, owned by this run)"
        else
          manual "the network ${name} (${id}) is no longer provably owned by this run; left untouched"
        fi
      fi
    done
    # 3. anchors by recorded id, then their volumes as part of the SAME daemon operation (`docker rm -v`); never `docker volume rm`
    for entry in "${reg_anchors[@]}"; do
      id=${entry%%|*}
      name=${entry#*|} # the anonymous volume names owned by this anchor (space separated)
      ok=1
      for v in $name; do [[ "$(label_of volume "$v")" == "$TOKEN" ]] || ok=0; done
      if docker container inspect "$id" >/dev/null 2>&1; then
        if [[ "$(label_of container "$id")" == "$TOKEN" ]] && ((ok == 1)); then
          docker rm -v "$id" >/dev/null 2>&1 || manual "could not remove the anchor ${id} (owned by this run); its volumes ${name} were not touched"
        else
          manual "the anchor ${id} or its volumes ${name} are no longer provably owned by this run; left untouched"
        fi
      else
        manual "the anchor container ${id} no longer exists although this run created it; its volumes ${name} (if present) were not removed"
      fi
      for v in $name; do
        if docker volume inspect "$v" >/dev/null 2>&1; then
          manual "the volume ${v} still exists after the removal of its anchor (another container references it, or the anchor was lost); it was left untouched and is never removed by this script"
        fi
      done
    done
    # 4. images built by this run, by recorded id
    for entry in "${reg_images[@]}"; do
      id=${entry%%|*}
      tag=${entry#*|}
      if docker image inspect "$tag" >/dev/null 2>&1; then
        if [[ "$(docker image inspect --format '{{.Id}}' "$tag" 2>/dev/null)" == "$id" && "$(label_of image "$tag")" == "$TOKEN" ]]; then
          docker image rm "$id" >/dev/null 2>&1 || manual "could not remove the image ${tag} (${id}, owned by this run)"
        else
          manual "the image ${tag} is no longer provably owned by this run; left untouched"
        fi
      fi
    done
    # 5. report anything that is still there: owned (cleanup incomplete) or merely named like the run (not owned: never removed)
    local left
    left=$(docker ps -a --format '{{.Names}}' --filter "name=${PROJECT}" 2>/dev/null || true)
    [[ -z $left ]] || manual "containers still present: ${left//$'\n'/,} (inspect with: docker ps -a --filter label=${LABEL_KEY}=<token> / --filter name=${PROJECT})"
    left=$({ docker volume ls -q --filter "name=${PROJECT}"; docker volume ls -q --filter "label=${LABEL_KEY}=${TOKEN}"; } 2>/dev/null | sort -u || true)
    [[ -z $left ]] || manual "volumes still present: ${left//$'\n'/,} (docker volume ls --filter name=${PROJECT} / --filter label=${LABEL_KEY}=<token>; inspect their labels and referencing containers before removing anything)"
    left=$(docker network ls --format '{{.Name}}' --filter "name=${PROJECT}" 2>/dev/null || true)
    [[ -z $left ]] || manual "networks still present: ${left//$'\n'/,} (docker network ls --filter name=${PROJECT}; inspect their labels before removing anything)"
    for entry in "${reg_images[@]}"; do
      tag=${entry#*|}
      ! docker image inspect "$tag" >/dev/null 2>&1 || manual "image ${tag} still present"
    done
    for v in "${verify_tokens[@]}"; do
      left=$({ docker ps -a -q --no-trunc --filter "label=org.sacacuenta.verify-image.token=${v}"; docker volume ls -q --filter "label=org.sacacuenta.verify-image.token=${v}"; } 2>/dev/null | paste -sd, - || true)
      [[ -z $left ]] || manual "Docker objects of a scripts/verify-image.sh invocation of this run are still present: ${left} (label org.sacacuenta.verify-image.token=${v}; inspect them before removing anything)"
    done
  fi
  if [[ -n "$work_dir" && "$work_dir" == */sacacuenta-rollback-rehearsal.* ]]; then rm -rf -- "$work_dir"; fi
  [[ -z "$work_dir" || ! -e "$work_dir" ]] || manual "the temporary directory ${work_dir} could not be removed"
  if ((cleanup_failed == 1)); then
    status=1
  elif ((preflight_done == 1)); then
    pass 'cleanup removed every container, network, anchored volume and image registered by this run after re-verifying its ownership token (no docker volume rm was issued), found no object left from the scripts/verify-image.sh invocations (checked by their tokens), and removed the temporary directory; nothing else was touched'
  fi
  if ((status == 0)); then
    printf 'RESULT: PASS (%s -> %s, rolled back to %s)\n' "${prev_version}" "${cand_version}" "${prev_version}"
  else
    printf 'RESULT: FAIL\n' >&2
    status=1
  fi
  exit "$status"
}

# ---- arguments -------------------------------------------------------------------------------------------------------------

build_mode=0
case $# in
  0) build_mode=1 ;;
  2)
    prev_version=$1
    cand_version=$2
    ;;
  *) usage ;;
esac
if ((build_mode == 0)); then
  for v in "$prev_version" "$cand_version"; do
    [[ $v =~ $VERSION_RE && $v != latest ]] || { printf 'rollback-rehearsal: %q is not an immutable version tag (never `latest`)\n' "$v" >&2; usage; }
  done
  [[ "$prev_version" != "$cand_version" ]] || { printf 'rollback-rehearsal: <previousVersion> and <candidateVersion> must differ\n' >&2; usage; }
else
  prev_version="rehearsal-${RUN_ID}-previous"
  cand_version="rehearsal-${RUN_ID}-candidate"
fi
readonly prev_image="sacacuenta:${prev_version}"
readonly cand_image="sacacuenta:${cand_version}"

# From here on objects may be created: every exit path cleans up (usage errors above create nothing and touch no Docker object).
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# ---- 1. prerequisites ------------------------------------------------------------------------------------------------------

printf 'P10-T08 rollback rehearsal, project %s\n' "$PROJECT"
((BASH_VERSINFO[0] >= 4)) || fail 'bash >= 4 is required'
command -v docker >/dev/null 2>&1 || fail 'Docker CLI is unavailable'
docker version >/dev/null 2>&1 || fail 'Docker daemon is unavailable'
docker_versions="$(docker version --format 'client {{.Client.Version}}, server {{.Server.Version}}')"
compose_version="$(docker compose version --short 2>/dev/null)" || fail 'the Docker Compose plugin is unavailable'
for tool in awk sed od seq sha256sum tr cut paste; do command -v "$tool" >/dev/null 2>&1 || fail "${tool} is unavailable on the host"; done
[[ -f "${ROOT_DIR}/compose.yaml" && -d "${ROOT_DIR}/scripts" && -f "${ROOT_DIR}/scripts/backup.sh" && -f "${ROOT_DIR}/scripts/restore.sh" ]] \
  || fail 'run it from a checkout of the repository (compose.yaml and scripts/backup.sh, scripts/restore.sh are required)'
pass "prerequisites: Docker ${docker_versions}; Docker Compose ${compose_version}"

preflight

work_dir="$(mktemp -d "${TMPDIR:-/tmp}/sacacuenta-rollback-rehearsal.XXXXXX")"
override_file="${work_dir}/override.yaml"
# The only changes to compose.yaml for the rehearsal: no host port is published (the checks run inside the containers), the service
# carries the run token, and the data volume and the network are EXTERNAL: this script creates them (the volume as an anonymous volume
# owned by an anchor container, with the token) and Compose never creates, adopts or deletes a volume or network. Before the anchors
# exist a placeholder volume name is rendered (validation only); the file is rewritten with the real name before the first container.
write_override() { # write_override <data volume name>
  printf 'services:\n  app:\n    ports: !reset []\n    labels:\n      %s: "%s"\nvolumes:\n  sacacuenta-data:\n    external: true\n    name: "%s"\nnetworks:\n  default:\n    external: true\n    name: "%s"\n' \
    "$LABEL_KEY" "$TOKEN" "$1" "$NETWORK" >"$override_file"
}
write_override "$VALIDATION_VOLUME"

# ---- 2. the two images ---------------------------------------------------------------------------------------------------

if ((build_mode == 1)); then
  command -v git >/dev/null 2>&1 && command -v tar >/dev/null 2>&1 || fail 'git and tar are needed to build the images'
  git -C "$ROOT_DIR" rev-parse --verify HEAD >/dev/null 2>&1 || fail 'no committed tree to build the images from'
  # The SOURCE declarations are validated before the first image is built. The mapper only needs node: the pinned base image
  # of the Dockerfile provides it (the build pulls the same image anyway; a pinned digest only, never a floating tag).
  base_image=$(sed -n 's/^FROM \(node:[^ ]*@sha256:[0-9a-f]\{64\}\)\( .*\)\{0,1\}$/\1/p' "${ROOT_DIR}/Dockerfile" | head -n 1)
  [[ -n $base_image ]] || fail 'the Dockerfile has no pinned node base image (FROM node:<tag>@sha256:<digest>) to validate the compose source with'
  docker image inspect "$base_image" >/dev/null 2>&1 || docker pull -q "$base_image" >/dev/null || fail "the pinned base image ${base_image} is not available"
  validate_source "$base_image"
  pass 'the SOURCE compose configuration (every top-level network and volume declaration, unused ones included) is fully mapped for both versions, validated before any image, network, volume or container exists'
  sha=$(git -C "$ROOT_DIR" rev-parse HEAD)
  build_time=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  ctx="${work_dir}/context"
  mkdir "$ctx"
  git -C "$ROOT_DIR" archive HEAD | tar -x -C "$ctx"
  build_owned "$cand_image" --build-arg APP_VERSION=0.0.0-rehearsal-candidate \
    --build-arg "BUILD_SHA=${sha}" --build-arg "BUILD_TIME=${build_time}" "$ctx"
  newest=$(find "$ctx/migrations" -maxdepth 1 -type f -name '[0-9][0-9][0-9][0-9]_*.sql' | sort | tail -n 1)
  [[ -n "$newest" ]] || fail 'the committed tree has no migration to leave out of the previous image'
  rm -f -- "$newest"
  build_owned "$prev_image" --label "org.sacacuenta.rollback-rehearsal.omitted-migration=$(basename "$newest")" \
    --build-arg APP_VERSION=0.0.0-rehearsal-previous --build-arg "BUILD_SHA=${sha}" --build-arg "BUILD_TIME=${build_time}" "$ctx"
  rm -rf -- "$ctx"
  pass "built ${cand_image} (committed tree ${sha:0:12}) and ${prev_image} (the same tree without migration $(basename "$newest"))"
fi
docker image inspect "$prev_image" >/dev/null 2>&1 || fail "the previous image ${prev_image} does not exist locally (this script never builds or pulls images you name)"
docker image inspect "$cand_image" >/dev/null 2>&1 || fail "the candidate image ${cand_image} does not exist locally (this script never builds or pulls images you name)"
if ((build_mode == 0)); then
  validate_source "$prev_image" "$cand_image"
  pass 'the SOURCE compose configuration (every top-level network and volume declaration, unused ones included) is fully mapped for both versions, validated before any network, volume or container exists'
fi
prev_id=$(docker image inspect --format '{{.Id}}' "$prev_image")
cand_id=$(docker image inspect --format '{{.Id}}' "$cand_image")
[[ "$prev_id" != "$cand_id" ]] || fail 'the previous and the candidate tag name the same image'
env_of() { docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1" | sed -n "s/^$2=//p"; }
prev_app_version=$(env_of "$prev_image" APP_VERSION)
cand_app_version=$(env_of "$cand_image" APP_VERSION)
printf 'IMAGE previous  %s  id=%s  APP_VERSION=%s\n' "$prev_image" "$prev_id" "${prev_app_version:-unknown}"
printf 'IMAGE candidate %s  id=%s  APP_VERSION=%s\n' "$cand_image" "$cand_id" "${cand_app_version:-unknown}"
pass 'both images exist locally under immutable version tags; their image IDs are recorded above'

# compose configuration (rendered, never started): the version is mandatory, the rendered image is the immutable tag, ads are off.
CURRENT_VERSION="$prev_version"
rendered=$(compose config) || fail 'docker compose config failed for the previous version'
grep -Fxq "    image: ${prev_image}" <<<"$rendered" || fail 'compose does not render the image sacacuenta:<version> exactly'
grep -Fq ':latest' <<<"$rendered" && fail 'the rendered compose configuration contains :latest'
grep -Fq 'ADS_ENABLED: "false"' <<<"$rendered" || fail 'compose does not set ADS_ENABLED to "false"'
grep -Eq '^    ports:' <<<"$rendered" && fail 'the rehearsal override still publishes a host port'
if (unset SACACUENTA_VERSION; docker compose -p "${PROJECT}" -f "${ROOT_DIR}/compose.yaml" config -q >/dev/null 2>&1); then
  fail 'compose accepted an unset SACACUENTA_VERSION (ARC-DOCKER-7: there must be no default)'
fi
pass "compose config: image ${prev_image}, ADS_ENABLED false, no :latest, no host port; an unset SACACUENTA_VERSION is refused"
# The whole rendered configuration must be one the rehearsal maps (any other setting, including a non-empty network ipam, is refused HERE,
# before a network, volume or container is created).
for v in "$prev_version" "$cand_version"; do
  CURRENT_VERSION="$v"
  map_config "sacacuenta:${v}" >/dev/null || fail "the rendered compose.yaml for sacacuenta:${v} uses a setting the rehearsal does not map (see the message above); nothing was created; failing closed"
done
CURRENT_VERSION="$prev_version"
pass 'the rendered compose.yaml is fully mapped for both versions (no unsupported setting, empty network ipam), validated before any network, volume or container exists'

# scripts/verify-image.sh removes its own containers and anonymous volumes. Each invocation gets a fresh token that its
# objects carry, so what it leaves behind is attributable WITHOUT any inventory inference: the objects it reported must be gone, nothing
# may carry its token, and its own cleanup verification line must be present. A leftover is reported, never removed by this script.
verify_check() { # verify_check <image> <token> <output> <exit status of verify-image>
  local image=$1 vtoken=$2 out=$3 rc=$4 line left bad=0
  while IFS= read -r line; do
    case $line in
      'OWNED-VOLUME '*) docker volume inspect "$(awk '{print $2}' <<<"$line")" >/dev/null 2>&1 && { manual "verify-image left the anonymous volume it reported: ${line}"; bad=1; } ;;
      'OWNED-CONTAINER '*) docker container inspect "$(awk '{print $2}' <<<"$line")" >/dev/null 2>&1 && { manual "verify-image left the container it reported: ${line}"; bad=1; } ;;
    esac
  done <<<"$out"
  left=$({ docker ps -a -q --no-trunc --filter "label=org.sacacuenta.verify-image.token=${vtoken}"; docker volume ls -q --filter "label=org.sacacuenta.verify-image.token=${vtoken}"; } 2>/dev/null | paste -sd, - || true)
  [[ -z $left ]] || { manual "Docker objects carrying the verify-image token of ${image} are still present: ${left} (not removed by this script)"; bad=1; }
  if ((rc != 0)); then
    printf '%s\n' "$out" | tail -n 20 >&2
    fail "scripts/verify-image.sh failed for ${image}"
  fi
  ((bad == 0)) || fail "scripts/verify-image.sh left Docker resources behind for ${image}; failing closed"
  grep -q '^PASS: cleanup verified: ' <<<"$out" && grep -Fxq "verify-image: all assertions passed for ${image}" <<<"$out" \
    || fail "scripts/verify-image.sh did not report a verified cleanup for ${image}"
  [[ $(grep -c '^OWNED-VOLUME ' <<<"$out") -ge 1 ]] || fail "scripts/verify-image.sh reported no owned anonymous volume for ${image} (the image declares /data, so the evidence is missing)"
}
for image in "$prev_image" "$cand_image"; do
  vtoken=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  [[ $vtoken =~ ^[0-9a-f]{32}$ ]] || fail 'could not draw a verify-image token'
  verify_tokens+=("$vtoken")
  vrc=0
  verify_out=$(SACACUENTA_VERIFY_IMAGE_TOKEN="$vtoken" bash "${ROOT_DIR}/scripts/verify-image.sh" "$image" 2>&1) || vrc=$?
  verify_check "$image" "$vtoken" "$verify_out" "$vrc"
done
pass 'scripts/verify-image.sh passes for the previous and the candidate image and each invocation left no container, no anonymous volume and nothing carrying its own token (verified by exact id and token)'

# ---- node programs that run INSIDE the containers (data and cookies never leave them except as printed digests) -----------

# `table <name> <rows> <sha256>` for every table except schema_migrations, `migration <id> <name> <checksum> <applied_at>`, `integrity <r>`.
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

# `migfile <id> <name> <sha256 of the file bytes>` for every migration file shipped in the image.
readonly MIGFILES_JS='
const fs = require("node:fs");
const { createHash } = require("node:crypto");
for (const f of fs.readdirSync("/app/migrations").filter((n) => n.endsWith(".sql")).sort()) {
  const m = /^(\d{4})_(.+)\.sql$/.exec(f);
  console.log("migfile " + Number(m[1]) + " " + m[2] + " " + createHash("sha256").update(fs.readFileSync("/app/migrations/" + f)).digest("hex"));
}
'

# Deterministic synthetic rows in tables that exist in every release. argv[1] = database file.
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

# Presents an EXISTING cookie (env REHEARSAL_COOKIE, by name): the application must resolve it to its stored user without issuing a
# new cookie. Prints the non-secret user id the stored digest maps to. The raw cookie must not be in the database.
readonly CHECK_SESSION_JS='
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const presented = process.env.REHEARSAL_COOKIE;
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

# Prints "<status>\n<body>" of GET <argv[1]> on the application listening inside the container.
readonly HTTP_JS='
fetch("http://127.0.0.1:3000" + process.argv[1], { signal: AbortSignal.timeout(4000) }).then(async (r) => { process.stdout.write(r.status + "\n" + await r.text()); })
  .catch((error) => { process.stderr.write(String(error)); process.exit(1); });
'

# Prints "<octal mode> <kind>" of argv[1] (kind d or f) so that permissions can be asserted without a shell.
readonly MODE_JS='
const fs = require("node:fs");
const s = fs.statSync(process.argv[1]);
console.log((s.mode & 0o777).toString(8) + " " + (s.isDirectory() ? "d" : "f") + " " + s.uid);
'

# Overwrites the database with synthetic garbage (the injected failure) and removes its stale sidecar files.
readonly CORRUPT_JS='
const fs = require("node:fs");
fs.writeFileSync("/data/sacacuenta.sqlite", Buffer.alloc(8192, 0x58));
for (const suffix of ["-wal", "-shm"]) fs.rmSync("/data/sacacuenta.sqlite" + suffix, { force: true });
console.log("injected");
'

# Lists the files of /data (names only).
readonly LISTDATA_JS='console.log(require("node:fs").readdirSync("/data").sort().join("\n"));'

# ---- helpers ---------------------------------------------------------------------------------------------------------------

only() { grep "^$1 " <<<"$2" || true; }
count() { local n; n=$(grep -c "^$1 " <<<"$2" || true); printf '%s' "$n"; }
# Each line of $1 must be present, unchanged, in $2.
lines_kept() { local line; while IFS= read -r line; do [[ -z "$line" ]] || grep -Fxq -- "$line" <<<"$2" || return 1; done <<<"$1"; }
# `migration <id> <name> <checksum> <applied_at>` against `migfile <id> <name> <checksum>`: every recorded row names a shipped file.
migrations_match_files() {
  local rows=$1 files=$2 line
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    line=${line% *}
    grep -Fxq -- "migfile ${line#migration }" <<<"$files" || return 1
  done <<<"$rows"
}

# GET <path> on the running app: prints "<status>\n<body>"; fails when the app does not answer.
http() { docker exec "$(app_id)" node -e "$HTTP_JS" "$1"; }
fp_live() { docker exec "$(app_id)" node -e "$FINGERPRINT_JS" "${1:-/data/sacacuenta.sqlite}"; }
fp_file() { ops_run "$1" node -e "$FINGERPRINT_JS" "$2"; } # fp_file <image> <path inside the container>

# Waits until /ready is 200 with every check true. A container that stops or restarts before that is a failure.
wait_ready() {
  local deadline=$((SECONDS + 120)) response='' cid state
  while ((SECONDS < deadline)); do
    cid=$(app_id)
    if [[ -n "$cid" ]]; then
      state=$(docker inspect --format '{{.State.Running}} {{.State.Restarting}}' "$cid" 2>/dev/null || echo 'false true')
      if [[ "$state" == 'true false' ]] && response=$(docker exec "$cid" node -e "$HTTP_JS" /ready 2>/dev/null); then
        [[ "${response%%$'\n'*}" == 200 ]] || fail "/ready answered ${response%%$'\n'*}: ${response#*$'\n'}"
        [[ "${response#*$'\n'}" == '{"status":"ready","checks":{"config":true,"dataDir":true,"database":true,"migrations":true}}' ]] \
          || fail "/ready does not report every check true: ${response#*$'\n'}"
        return 0
      fi
      [[ "$state" == 'true false' || "$state" == 'true true' ]] || {
        docker logs --tail 20 "$cid" >&2 || true
        fail 'the application container stopped before it was ready'
      }
    fi
    sleep 1
  done
  fail 'the application was not ready within 120 seconds'
}

# The standard checks of a deployed version: running image identity, /health, /ready, /version, /api/ads (ads are OFF).
check_deployment() { # check_deployment <expected image id> <expected APP_VERSION> <label>
  local want_id=$1 want_version=$2 label=$3 cid health version ads
  cid=$(app_id)
  [[ "$(docker inspect --format '{{.Image}}' "$cid")" == "$want_id" ]] || fail "${label}: the running container does not use the expected image ID ${want_id}"
  wait_ready
  health=$(http /health)
  [[ "${health%%$'\n'*}" == 200 ]] || fail "${label}: /health answered ${health%%$'\n'*}"
  version=$(http /version)
  [[ "${version%%$'\n'*}" == 200 ]] || fail "${label}: /version answered ${version%%$'\n'*}"
  [[ "${version#*$'\n'}" == *"\"version\":\"${want_version:-unknown}\""* ]] || fail "${label}: /version is ${version#*$'\n'}, expected version ${want_version:-unknown}"
  ads=$(http /api/ads)
  [[ "${ads%%$'\n'*}" == 404 ]] || fail "${label}: /api/ads answered ${ads%%$'\n'*}; advertising must be OFF (404)"
  pass "${label}: image ID matches; /health 200; /ready 200 (config, dataDir, database, migrations true); /version ${want_version:-unknown}; /api/ads 404 (ads off)"
}

# ---- migration sets of the two images --------------------------------------------------------------------------------------

migfiles_prev=$(docker run --rm --entrypoint node "$prev_image" -e "$MIGFILES_JS")
migfiles_cand=$(docker run --rm --entrypoint node "$cand_image" -e "$MIGFILES_JS")
n_prev=$(count migfile "$migfiles_prev")
n_cand=$(count migfile "$migfiles_cand")
((n_prev >= 1)) || fail "image ${prev_image} ships no migrations"
((n_cand > n_prev)) || fail "image ${cand_image} ships ${n_cand} migrations and ${prev_image} ships ${n_prev}: there is no schema change to upgrade across, so this rehearsal proves nothing"
lines_kept "$migfiles_prev" "$migfiles_cand" || fail "the migrations of ${prev_image} are not an unchanged prefix of those of ${cand_image} (ARC-DB-3)"
pass "${prev_image} ships ${n_prev} migrations; ${cand_image} ships the same ${n_prev} unchanged plus $((n_cand - n_prev)) new"

# ---- 3. deploy N (exact-name docker create from the rendered compose.yaml) -------------------------------------------------------------------------------------------

own_network "$NETWORK"
own_anchor data /data
DATA_VOLUME=$anchor_volume
own_anchor backups /backups
BACKUPS=$anchor_volume
write_override "$DATA_VOLUME"
docker run --rm -u 0 --name "${PROJECT}-chown" --label "${LABEL_KEY}=${TOKEN}" --entrypoint sh -v "${BACKUPS}:/backups" "$prev_image" -c 'chown 10001:10001 /backups && chmod 700 /backups'
pass "created and verified the run-owned network ${NETWORK} and the two anchors with their anonymous token-labeled volumes (data ${DATA_VOLUME:0:12}…, backups ${BACKUPS:0:12}…; backup volume owner ${RUNTIME_UID}, mode 0700)"

CURRENT_VERSION="$prev_version"
deploy_app
[[ "$(label_of volume "$DATA_VOLUME")" == "$TOKEN" && "${reg_anchors[0]#*|}" == "$DATA_VOLUME" ]] || fail "the data volume is not the volume owned by the data anchor of this run"
check_deployment "$prev_id" "$prev_app_version" "N (${prev_version}) deployed"

# ---- 4. synthetic data ------------------------------------------------------------------------------------------------

session_cookie=$(docker exec "$(app_id)" node -e "$NEW_SESSION_JS")
[[ -n "$session_cookie" ]] || fail 'N did not issue an identity cookie'
identity_n=$(docker exec -e REHEARSAL_COOKIE="$session_cookie" "$(app_id)" node -e "$CHECK_SESSION_JS")
[[ -n "$identity_n" ]] || fail 'N did not persist the identity'
docker exec "$(app_id)" node -e "$POPULATE_JS" /data/sacacuenta.sqlite
pass 'N created an anonymous identity (cookie kept in shell memory only) and 25 users + 40 rate snapshots (synthetic)'

app_op restart
wait_ready
[[ "$(docker exec -e REHEARSAL_COOKIE="$session_cookie" "$(app_id)" node -e "$CHECK_SESSION_JS")" == "$identity_n" ]] || fail 'the identity cookie no longer resolves after the restart of N'
fp_n=$(fp_live)
[[ "$(only integrity "$fp_n")" == 'integrity ok' ]] || fail 'integrity_check of the data under N is not ok'
grep -Eq '^table users 2[0-9]+ ' <<<"$fp_n" || fail 'the 25 users are not in the data after the restart of N'
grep -Eq '^table rate_snapshots 40 ' <<<"$fp_n" || fail 'the 40 rate snapshots are not in the data after the restart of N'
migrations_n=$(only migration "$fp_n")
[[ "$(count migration "$fp_n")" -eq "$n_prev" ]] || fail "N recorded $(count migration "$fp_n") migrations, expected ${n_prev}"
migrations_match_files "$migrations_n" "$migfiles_prev" || fail 'the migrations recorded under N differ from the files in the N image'
pass 'restart of N: rows, identity cookie and the recorded migrations are unchanged (ARC-DOCKER-4)'

# ---- 5. MANDATORY pre-upgrade backup ----------------------------------------------------------------------------------

backup_out=$(RW_BACKUPS=1 ops_run "$prev_image" sh /ops/backup.sh --backup-dir /backups) || fail 'the pre-upgrade backup failed: the upgrade is not started'
grep -q '^integrity_check: ok$' <<<"$backup_out" || fail 'the pre-upgrade backup was not verified: the upgrade is not started'
backup_path=$(sed -n 's/^backup: //p' <<<"$backup_out")
[[ "$backup_path" == /backups/sacacuenta-*.sqlite ]] || fail "unexpected backup path: ${backup_path}"
[[ "$(ops_run "$prev_image" node -e "$MODE_JS" "$backup_path")" == "600 f ${RUNTIME_UID}" ]] || fail 'the backup file is not mode 0600 owned by the runtime user'
[[ "$(ops_run "$prev_image" node -e "$MODE_JS" /backups)" == "700 d ${RUNTIME_UID}" ]] || fail 'the backup directory is not mode 0700 owned by the runtime user'
fp_backup=$(fp_file "$prev_image" "$backup_path")
[[ "$(only integrity "$fp_backup")" == 'integrity ok' ]] || fail 'integrity_check of the pre-upgrade backup is not ok'
[[ "$(only table "$fp_backup")" == "$(only table "$fp_n")" && "$(only migration "$fp_backup")" == "$migrations_n" ]] \
  || fail 'the pre-upgrade backup differs from the live data of N'
pass "mandatory pre-upgrade backup ${backup_path##*/}: online, integrity ok, file 0600 in a 0700 directory, equal to the live data of N"

# ---- 6. upgrade to N+1 -------------------------------------------------------------------------------------------------

CURRENT_VERSION="$cand_version"
deploy_app
check_deployment "$cand_id" "$cand_app_version" "N+1 (${cand_version}) deployed over the same volume"
fp_up=$(fp_live)
[[ "$(only integrity "$fp_up")" == 'integrity ok' ]] || fail 'integrity_check after the upgrade is not ok'
lines_kept "$(only table "$fp_n")" "$fp_up" || fail 'data present under N changed or disappeared after the upgrade to N+1'
migrations_up=$(only migration "$fp_up")
[[ "$(count migration "$fp_up")" -eq "$n_cand" ]] || fail "after the upgrade $(count migration "$fp_up") migrations are recorded, expected ${n_cand}"
lines_kept "$migrations_n" "$migrations_up" || fail 'a migration applied under N was re-applied or altered by N+1'
migrations_match_files "$migrations_up" "$migfiles_cand" || fail 'the migrations recorded after the upgrade differ from the files in the N+1 image'
[[ "$(docker exec -e REHEARSAL_COOKIE="$session_cookie" "$(app_id)" node -e "$CHECK_SESSION_JS")" == "$identity_n" ]] \
  || fail 'the identity cookie created under N does not resolve to the same user under N+1'
pass "upgrade: every table of N is identical, $((n_cand - n_prev)) migration(s) applied once, the identity cookie resolves to the same user"

post_cookie=$(docker exec "$(app_id)" node -e "$NEW_SESSION_JS")
[[ -n "$post_cookie" ]] || fail 'N+1 did not issue a new identity cookie'
fp_post=$(fp_live)
[[ "$(only table "$fp_post")" != "$(only table "$fp_n")" ]] || fail 'the post-upgrade write did not change the data'
pass 'N+1 accepted new data after the upgrade (a new anonymous identity): this write is NOT in the backup and is expected to be lost by the rollback'

# ---- 7. FAILURE INJECTION -----------------------------------------------------------------------------------------------

app_op stop
[[ "$(ops_run "$cand_image" node -e "$CORRUPT_JS")" == injected ]] || fail 'the failure injection did not run'
app_op start
deadline=$((SECONDS + 90))
injected=0
while ((SECONDS < deadline)); do
  cid=$(app_id)
  if [[ -n "$cid" && "$(docker inspect --format '{{.State.Running}} {{.State.Restarting}}' "$cid" 2>/dev/null)" == 'true false' ]] && response=$(docker exec "$cid" node -e "$HTTP_JS" /ready 2>/dev/null); then
    [[ "${response%%$'\n'*}" != 200 ]] || fail 'the application reported ready on a damaged database: the failure injection did not take effect'
    if [[ "${response%%$'\n'*}" == 503 && "${response#*$'\n'}" == *'"database":false'* ]]; then injected=1; break; fi
  fi
  sleep 1
done
((injected == 1)) || fail 'the injected failure was not observed (expected /ready 503 with "database":false)'
pass 'FAILURE INJECTED: the database file of N+1 was overwritten with garbage; the container runs but /ready is 503 with "database":false (the upgrade is declared failed)'

# ---- 8. ROLLBACK ---------------------------------------------------------------------------------------------------------

app_op remove
docker volume inspect "$DATA_VOLUME" >/dev/null 2>&1 || fail 'the data volume vanished when the stack was removed (down must not delete volumes)'
[[ -z "$(docker ps -a --filter "label=com.docker.compose.project=${PROJECT}" -q)" ]] || fail 'a container of the failed deployment is still present'
pass 'the failed deployment was removed (by container id); the data volume and the backup volume were kept'

restore_out=$(ops_run "$prev_image" sh /ops/restore.sh "$backup_path" 2>&1) || fail "restore of the pre-upgrade backup failed: ${restore_out:-no output}"
grep -q '^integrity_check: ok$' <<<"$restore_out" || fail 'the restore did not verify the restored database'
grep -q '^previous database kept as: /data/sacacuenta.sqlite.pre-restore-' <<<"$restore_out" || fail 'the restore did not keep the damaged database for analysis'
[[ "$(ops_run "$prev_image" node -e "$LISTDATA_JS")" == *sacacuenta.sqlite.pre-restore-* ]] || fail 'no sacacuenta.sqlite.pre-restore-* file exists after the restore'
pass 'scripts/restore.sh (run from the previous image N) verified and restored the pre-upgrade backup; the damaged database is kept as sacacuenta.sqlite.pre-restore-*'

CURRENT_VERSION="$prev_version"
deploy_app
check_deployment "$prev_id" "$prev_app_version" "ROLLBACK: N (${prev_version}) redeployed on the restored volume"

fp_back=$(fp_live)
[[ "$(only integrity "$fp_back")" == 'integrity ok' ]] || fail 'integrity_check after the rollback is not ok'
[[ "$(only table "$fp_back")" == "$(only table "$fp_n")" ]] || fail 'the rolled-back data (row counts and content hashes) differ from the pre-upgrade data'
[[ "$(only migration "$fp_back")" == "$migrations_n" && "$(count migration "$fp_back")" -eq "$n_prev" ]] || fail 'schema_migrations after the rollback is not the pre-upgrade one'
[[ "$(docker exec -e REHEARSAL_COOKIE="$session_cookie" "$(app_id)" node -e "$CHECK_SESSION_JS")" == "$identity_n" ]] || fail 'the identity cookie of N does not resolve after the rollback'
if docker exec -e REHEARSAL_COOKIE="$post_cookie" "$(app_id)" node -e "$CHECK_SESSION_JS" >/dev/null 2>&1; then
  fail 'the identity created after the backup still exists after the rollback (the restore did not return the pre-upgrade state)'
fi
pass 'ROLLBACK DATA INTEGRITY: integrity ok; every table has the pre-upgrade row count and SHA-256; schema_migrations is the pre-upgrade one; the pre-upgrade identity cookie resolves; the post-upgrade identity is gone'

fp_before_restart=$fp_back
app_op restart
wait_ready
fp_after_restart=$(fp_live)
[[ "$(only table "$fp_after_restart")" == "$(only table "$fp_before_restart")" && "$(only migration "$fp_after_restart")" == "$migrations_n" ]] \
  || fail 'a restart after the rollback changed the data or schema_migrations'
[[ "$(http /api/ads | head -n 1)" == 404 ]] || fail 'advertising is not off after the rollback'
pass 'a restart after the rollback changes nothing; advertising is still off (/api/ads 404)'

unset session_cookie post_cookie
pass 'all P10-T08 assertions passed; cleanup runs next and removes only the objects of this invocation'
