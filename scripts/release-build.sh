#!/usr/bin/env bash
# Author: Roberto Martin — www.getconnection.us
# Build the versioned, immutable-by-convention release image sacacuenta:<VERSION> LOCALLY.
#
# Usage:  bash scripts/release-build.sh [--registry <path>] [--check]
#   --registry <path>  also add the local tag <path>/sacacuenta:<VERSION> (e.g. registry.example/team). No login, no push.
#   --check            run every guard (VERSION, branch, clean tree, tag, image) and print the plan; do not build.
#
# Guards (fail closed, checked BEFORE any build; nothing is changed on failure):
#   1. VERSION holds exactly one SemVer core `MAJOR.MINOR.PATCH` (no `v`, no spaces, no pre-release, one final newline);
#   2. the current branch is exactly `main` (never switched by this script);
#   3. the working tree is completely clean: no staged, unstaged or untracked file (git status --porcelain
#      --untracked-files=all is empty; ignored files do not count);
#   4. no git tag v<VERSION> exists (looked up locally; no remote is contacted);
#   5. the local image sacacuenta:<VERSION> does not exist yet (a released version is never re-tagged).
#
# Build: one `docker build` with APP_VERSION (= VERSION), BUILD_SHA (= full `git rev-parse HEAD`) and BUILD_TIME
# (UTC ISO-8601 `YYYY-MM-DDTHH:MM:SSZ`, computed ONCE and reused for the build arg and the label) and the OCI labels
# org.opencontainers.image.{version,revision,created,source}. The Dockerfile is not modified: the build args are the ones
# it already declares (ARC-CFG-5) and the labels are passed with --label.
#
# Source label: RELEASE_SOURCE (explicit) or the `origin` URL, in both cases passed through sanitize_source BEFORE any print,
# build argument or label: URL user-info (`user:password@`), query and fragment are removed; the scheme, host, port and path
# are kept; a value that cannot be sanitized safely is refused (explicit) or replaced by `unknown` (origin). The raw value is
# never printed.
#
# This script never creates or pushes a git tag, never commits, never pushes an image, never tags `latest` and never
# edits VERSION. Creating `vX.Y.Z` is a separate release step (docs/operations/RELEASING.md). No secret is read or printed.

set -Eeuo pipefail
IFS=$'\n\t'

readonly IMAGE_NAME='sacacuenta'
readonly SEMVER_RE='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
# Registry path: lowercase components separated by `/`; an optional host:port is allowed in the first component.
readonly REGISTRY_RE='^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?(/[a-z0-9]+([._-][a-z0-9]+)*)*$'

die() {
  printf 'release-build: REFUSED: %s\n' "$1" >&2
  exit "${2:-1}"
}

# Reduce a source reference to something safe to print and to store in image metadata. Prints the result; returns 1 when the
# value is unusable (empty, too long, whitespace/control characters, or credentials that cannot be separated safely).
sanitize_source() {
  local v="$1" scheme rest auth path pre tail
  [[ -n "${v}" && ${#v} -le 512 ]] || return 1
  [[ "${v}" =~ ^[^[:space:][:cntrl:]]+$ ]] || return 1
  v="${v%%#*}"
  v="${v%%\?*}"
  if [[ "${v}" =~ ^([A-Za-z][A-Za-z0-9+.-]*)://(.*)$ ]]; then
    scheme="${BASH_REMATCH[1]}"
    rest="${BASH_REMATCH[2]}"
    auth="${rest%%/*}"
    path=''
    [[ "${rest}" == */* ]] && path="/${rest#*/}"
    auth="${auth##*@}"
    if [[ -z "${auth}" ]]; then
      [[ "${scheme}" == 'file' ]] || return 1
    else
      [[ "${auth}" =~ ^([A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:[0-9]+)?$ ]] || return 1
    fi
    v="${scheme}://${auth}${path}"
  else
    pre="${v%%/*}"
    tail="${v#"${pre}"}"
    pre="${pre##*@}"
    v="${pre}${tail}"
    [[ "${v}" != *@* ]] || return 1
  fi
  [[ -n "${v}" ]] || return 1
  printf '%s' "${v}"
}

registry=''
check_only=0
while (($# > 0)); do
  case "$1" in
    --registry)
      (($# >= 2)) || die '--registry needs a path argument' 64
      registry="$2"
      shift 2
      ;;
    --check)
      check_only=1
      shift
      ;;
    *)
      die "unknown argument: $1 (usage: release-build.sh [--registry <path>] [--check])" 64
      ;;
  esac
done

if [[ -n "${registry}" ]]; then
  [[ "${registry}" =~ ${REGISTRY_RE} ]] || die "invalid --registry path (lowercase components separated by '/')" 64
  [[ "${registry}" != *latest* ]] || die "--registry must not contain 'latest'" 64
fi

command -v git >/dev/null 2>&1 || die 'git is not installed'
command -v docker >/dev/null 2>&1 || die 'docker is not installed'

# Always operate from the repository root, wherever the script is invoked from.
script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
repo_root="$(git -C "${script_dir}" rev-parse --show-toplevel 2>/dev/null)" || die 'not inside a git repository'
cd -- "${repo_root}"

# 1. VERSION: exactly one SemVer core, optionally followed by a single newline. Nothing is normalised or repaired.
[[ -f VERSION && ! -L VERSION ]] || die 'VERSION is missing or is not a regular file'
raw="$(cat -- VERSION; printf x)"
raw="${raw%x}"
raw="${raw%$'\n'}"
[[ -n "${raw}" ]] || die 'VERSION is empty'
[[ "${raw}" =~ ${SEMVER_RE} ]] || die 'VERSION is not a plain SemVer MAJOR.MINOR.PATCH (no v prefix, spaces, extra lines or pre-release)'
readonly VERSION_VALUE="${raw}"
readonly TAG_NAME="v${VERSION_VALUE}"
readonly IMAGE_REF="${IMAGE_NAME}:${VERSION_VALUE}"

# 2. Branch guard.
branch="$(git symbolic-ref --short -q HEAD || true)"
[[ "${branch}" == 'main' ]] || die "current branch is '${branch:-detached HEAD}', releases are built from 'main' only"

# 3. Clean-tree guard: staged, unstaged and untracked files all count.
dirty="$(git status --porcelain=v1 --untracked-files=all)"
if [[ -n "${dirty}" ]]; then
  printf 'release-build: working tree entries (git status --porcelain):\n%s\n' "${dirty}" >&2
  die 'working tree is not clean (staged, unstaged or untracked files present); no image was built'
fi

# 4. Existing-tag guard (local refs only).
if git rev-parse -q --verify "refs/tags/${TAG_NAME}" >/dev/null 2>&1; then
  die "git tag ${TAG_NAME} already exists; a released version is never rebuilt, bump VERSION"
fi

# 5. Image-immutability guard (needs the Docker daemon; read-only query).
docker version >/dev/null 2>&1 || die 'the Docker daemon is not reachable'
if docker image inspect "${IMAGE_REF}" >/dev/null 2>&1; then
  die "local image ${IMAGE_REF} already exists; never re-tag a released version"
fi

build_sha="$(git rev-parse HEAD)"
[[ "${build_sha}" =~ ^[0-9a-f]{40}$ ]] || die 'could not resolve a full 40-hex commit SHA'
build_time="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
[[ "${build_time}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die 'could not format BUILD_TIME'

# Source label: RELEASE_SOURCE (explicit) > the `origin` URL > `unknown` (ARC-CFG-6 spelling). Sanitized before any use.
source_url=''
if [[ -n "${RELEASE_SOURCE:-}" ]]; then
  source_url="$(sanitize_source "${RELEASE_SOURCE}")" || die 'RELEASE_SOURCE cannot be sanitized safely (empty, too long, whitespace, or credentials that cannot be removed); fix or unset it'
  [[ "${source_url}" == "${RELEASE_SOURCE}" ]] || printf 'release-build: note: user-info, query or fragment were removed from RELEASE_SOURCE\n' >&2
else
  origin_raw="$(git remote get-url origin 2>/dev/null || true)"
  if [[ -n "${origin_raw}" ]]; then
    source_url="$(sanitize_source "${origin_raw}")" || source_url=''
  fi
  unset origin_raw
fi
[[ -n "${source_url}" ]] || source_url='unknown'

printf 'release-build: image    %s\n' "${IMAGE_REF}"
printf 'release-build: version  %s (git tag to be created by the Owner: %s)\n' "${VERSION_VALUE}" "${TAG_NAME}"
printf 'release-build: revision %s\n' "${build_sha}"
printf 'release-build: created  %s\n' "${build_time}"
printf 'release-build: source   %s\n' "${source_url}"

if ((check_only == 1)); then
  printf 'release-build: --check: all guards passed; nothing was built\n'
  exit 0
fi

docker build \
  --tag "${IMAGE_REF}" \
  --build-arg "APP_VERSION=${VERSION_VALUE}" \
  --build-arg "BUILD_SHA=${build_sha}" \
  --build-arg "BUILD_TIME=${build_time}" \
  --label "org.opencontainers.image.version=${VERSION_VALUE}" \
  --label "org.opencontainers.image.revision=${build_sha}" \
  --label "org.opencontainers.image.created=${build_time}" \
  --label "org.opencontainers.image.source=${source_url}" \
  .

# Verify what was actually built (values, not just presence).
label() { docker image inspect --format "{{ index .Config.Labels \"$1\" }}" "${IMAGE_REF}"; }
[[ "$(label org.opencontainers.image.version)" == "${VERSION_VALUE}" ]] || die 'built image: version label mismatch'
[[ "$(label org.opencontainers.image.revision)" == "${build_sha}" ]] || die 'built image: revision label mismatch'
[[ "$(label org.opencontainers.image.created)" == "${build_time}" ]] || die 'built image: created label mismatch'
[[ "$(label org.opencontainers.image.source)" == "${source_url}" ]] || die 'built image: source label mismatch'

if [[ -n "${registry}" ]]; then
  docker tag "${IMAGE_REF}" "${registry}/${IMAGE_REF}"
  printf 'release-build: also tagged locally %s (not pushed)\n' "${registry}/${IMAGE_REF}"
fi

printf 'release-build: built %s from %s at %s. Next: verify, then the Owner creates git tag %s (see docs/operations/RELEASING.md).\n' \
  "${IMAGE_REF}" "${build_sha}" "${build_time}" "${TAG_NAME}"
