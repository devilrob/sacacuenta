#!/usr/bin/env bash
# Author: Roberto Martin — www.getconnection.us
#
# Secret-leak scanner (E-SEC-1/3/4/7; ARC-SEC-1/3/4).
#
# Scans, for the token canary and for generic secret patterns:
#   1. the WORKING TREE (what could be committed: tracked + untracked-but-not-ignored files when ROOT is a git
#      repository; otherwise every file under ROOT except the documented exclusions);
#   2. the built `.next` directory: the canary over everything except `.next/cache`; the generic patterns AND the name of
#      the token environment variable over the CLIENT bundles (`.next/static`) only, because server bundles may
#      legitimately read the variable by name while the browser must never see it (ARC-SEC-3);
#   3. optionally, an image tarball (`docker save` output or a plain tar): extracted into a private temporary directory
#      (members with absolute paths or `..` are refused; nested layer tarballs are extracted one level), then scanned.
#
# It NEVER prints a secret value, a matched line or a file's contents: a finding is reported as `FINDING <kind> <path>:<line>`
# and nothing else. Exit status: 0 = clean, 1 = at least one finding, 2 = usage or input error (nothing was scanned).
#
# Usage:  scripts/scan-secrets.sh [--root DIR] [--tarball FILE]... [--exclude PATH]... [--canary-env NAME]... [--canary-file FILE]...
#                                 [--require-next] [--no-next] [--help]
# Canary: when set, the value of ELTOQUE_API_TOKEN (the registered token variable) is always searched as a fixed string; add
#         more with --canary-env NAME (the value of the variable NAME, chosen by the caller) or --canary-file FILE (its first
#         line). Values shorter than 8 characters are ignored. No value is echoed, put in argv or written anywhere but a private
#         0600 temporary file that is removed on exit. The scanner defines no environment variable of its own.
#
# Generic patterns (extended regular expressions, case-insensitive where marked `i`). Every MATCH is judged on its own, never
# its line: a match is ignored only when its secret VALUE (the quoted literal of quoted-secret, the text after `=` of each env-assign word,
# the token after `Bearer `) is entirely synthetic, i.e. it starts with `test-only-not-a-secret` (E-SEC-3, E-SEC-4 canaries),
# `test-secret` or `REPLACE_` (an unreplaced placeholder) and continues only with letters, digits, `_`, `.` or `-`. A marker
# word elsewhere on the line (a comment, another string, `canary`) suppresses nothing, and a fake value never hides a second,
# real-looking value on the same line (plus the five exact legacy fixture literals named at FAKE_VALUE's definition). jwt, aws-key, github-token, slack-token and private-key matches are never excused. The
# fake-value rule never applies to the canary search itself.
#
#   private-key   i  -----BEGIN <anything> PRIVATE KEY-----
#   jwt           -  eyJ<10+>.<10+>.<10+> (three base64url segments)
#   bearer-value  -  `Bearer ` followed by 20+ token characters (a templated `Bearer ${...}` does not match)
#   quoted-secret i  (api key | secret | password | passwd | token)-like name, `:` or `=`, then a quoted 20+ character literal
#   env-assign    i  an unquoted `ELTOQUE_API_TOKEN=`/`COOKIE_SECRET=`/`ADMIN_PASSWORD=`-style assignment with an 8+ character value.
#                    The line starts with a run of whitespace-separated `NAME=value` words (an optional `export` first, spaces or
#                    tabs between); EVERY word of that run whose name holds TOKEN, SECRET, PASSWORD or API_KEY is judged on its own,
#                    so a synthetic first assignment never hides a later one.
#   aws-key       -  AKIA + 16 upper-case alphanumerics
#   github-token  -  gh[pousr]_ + 30+ alphanumerics
#   slack-token   -  xox[abprs]- + 10+ characters
# Exclusions (working-tree fallback and the git mode alike): `.git`, `node_modules`, `.next` (scanned by its own step),
# `coverage`, `test-results`, `playwright-report` (generated output) and `data` (runtime state). `.gitignore`d files are not part
# of the git-mode working tree, so a developer's local `.env` is never read by default; use --exclude PATH (repeatable,
# relative to ROOT) to leave out any other path, for instance an operator-private untracked file.

set -u -o pipefail

TOKEN_ENV_NAME="ELTOQUE_API_TOKEN"
FAKE_VALUE='^(test-only-not-a-secret|test-secret|REPLACE_)[A-Za-z0-9_.-]*$'
# Five fake values that older tasks' tests (tests/admin/*, tests/ads/tracking) already commit as leak canaries and that predate
# the E-SEC-3 prefix form. They are excused only when the WHOLE value equals one of them (an exact literal, never a substring,
# never a line); any other value, and any other value on the same line, is judged normally.
LEGACY_FAKE_VALUES='canary-password-8a27c1|sk-canary-metrics-secret-0123456789|sk-canary-provider-secret-0123456789|canary-cookie-secret-0123456789abcdef0123456789abcdef|p07t04-test-secret-0123456789abcdefghijklmnop'

declare -a PATTERN_IDS=(private-key jwt bearer-value quoted-secret env-assign aws-key github-token slack-token)
declare -A PATTERNS=(
  [private-key]='-----BEGIN [A-Z ]*PRIVATE KEY-----'
  [jwt]='eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'
  [bearer-value]='Bearer[ ]+[A-Za-z0-9_.=+/-]{20,}'
  [quoted-secret]='(api[_-]?key|secret|passwd|password|token)[A-Za-z_]*["'"'"']?[ ]*[:=][ ]*["'"'"'`][A-Za-z0-9_+/=.-]{20,}["'"'"'`]'
  [env-assign]='^[[:blank:]]*(export[[:blank:]]+)?[A-Za-z0-9_]+=[^[:space:]"]*([[:blank:]]+[A-Za-z0-9_]+=[^[:space:]"]*)*'
  [aws-key]='AKIA[0-9A-Z]{16}'
  [github-token]='gh[pousr]_[A-Za-z0-9]{30,}'
  [slack-token]='xox[abprs]-[A-Za-z0-9-]{10,}'
)
declare -A PATTERN_ICASE=([private-key]=1 [quoted-secret]=1 [env-assign]=1)

ROOT=""
declare -a TARBALLS=() EXCLUDES=() CANARY_ENVS=() CANARY_FILES=()
REQUIRE_NEXT=0
NO_NEXT=0
FINDINGS_FILE=""

usage() { sed -n '2,/^set -u/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }
die() { printf 'scan-secrets: %s\n' "$1" >&2; exit 2; }

while [ $# -gt 0 ]; do
  case "$1" in
    --root) [ $# -ge 2 ] || die "--root needs a directory"; ROOT="$2"; shift 2 ;;
    --tarball) [ $# -ge 2 ] || die "--tarball needs a file"; TARBALLS+=("$2"); shift 2 ;;
    --exclude) [ $# -ge 2 ] || die "--exclude needs a path"; EXCLUDES+=("$2"); shift 2 ;;
    --canary-env) [ $# -ge 2 ] || die "--canary-env needs a variable name"; [[ "$2" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "--canary-env needs a valid variable name"; CANARY_ENVS+=("$2"); shift 2 ;;
    --canary-file) [ $# -ge 2 ] || die "--canary-file needs a file"; CANARY_FILES+=("$2"); shift 2 ;;
    --require-next) REQUIRE_NEXT=1; shift ;;
    --no-next) NO_NEXT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done

if [ -z "$ROOT" ]; then ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; fi
[ -d "$ROOT" ] || die "root is not a directory: $ROOT"
ROOT="$(cd "$ROOT" && pwd -P)"
for tarball in "${TARBALLS[@]+"${TARBALLS[@]}"}"; do
  [ -f "$tarball" ] && [ -r "$tarball" ] || die "tarball is not a readable regular file: $tarball"
done
for canary_file in "${CANARY_FILES[@]+"${CANARY_FILES[@]}"}"; do
  [ -f "$canary_file" ] && [ -r "$canary_file" ] || die "canary file is not a readable regular file: $canary_file"
done
if [ "$REQUIRE_NEXT" = 1 ] && [ "$NO_NEXT" = 1 ]; then die "--require-next and --no-next are mutually exclusive"; fi

WORK="$(mktemp -d)" || die "cannot create a temporary directory"
chmod 700 "$WORK"
FINDINGS_FILE="$WORK/findings"; : > "$FINDINGS_FILE"
trap 'rm -rf "$WORK"' EXIT

# The canary values go into a private (0600) file read with `grep -f`, never into argv or the output.
CANARY_FILE="$WORK/canaries"
: > "$CANARY_FILE"; chmod 600 "$CANARY_FILE"
CANARY_COUNT=0
add_canary() { if [ "${#1}" -ge 8 ]; then printf '%s\n' "$1" >> "$CANARY_FILE"; CANARY_COUNT=$((CANARY_COUNT + 1)); fi; }
add_canary "${ELTOQUE_API_TOKEN:-}"
for canary_name in "${CANARY_ENVS[@]+"${CANARY_ENVS[@]}"}"; do add_canary "${!canary_name:-}"; done
for canary_file in "${CANARY_FILES[@]+"${CANARY_FILES[@]}"}"; do IFS= read -r canary_line < "$canary_file" || true; add_canary "${canary_line:-}"; done

# Keeps `path:line` and drops everything else (the matched text can be a secret).
locate() { sed -E 's/^(.*):([0-9]+):.*$/\1:\2/'; }

# real_matches ID: reads `grep -onZ` output turned into `path<SOH>line:match` and prints `path:line` for every match whose value
# is not entirely synthetic. The value is cut from the match itself (never from the rest of the line); the matched text is
# only compared here and is never printed.
real_matches() {
  awk -F'\001' -v id="$1" -v fake="$FAKE_VALUE" -v legacy="^($LEGACY_FAKE_VALUES)\$" '
    { p = index($2, ":"); if (p == 0) next; ln = substr($2, 1, p - 1); m = substr($2, p + 1); v = ""
      if (id == "quoted-secret") { b = substr(m, 1, length(m) - 1); if (match(b, /[^"\047`]*$/)) v = substr(b, RSTART) }
      else if (id == "env-assign") { # the leading run of NAME=value words; every sensitive word is judged on its own
        sub(/^[ \t]+/, "", m); sub(/^export[ \t]+/, "", m); n = split(m, w, /[ \t]+/); bad = 0
        for (i = 1; i <= n; i++) { e = index(w[i], "="); if (e == 0) continue
          nm = toupper(substr(w[i], 1, e - 1)); val = substr(w[i], e + 1); sub(/\$.*/, "", val)
          if (nm !~ /(TOKEN|SECRET|PASSWORD|API_KEY)/ || length(val) < 8) continue
          if (val ~ fake || val ~ legacy) continue
          bad = 1 }
        if (bad) print $1 ":" ln
        next }
      else if (id == "bearer-value") { v = m; sub(/^Bearer[ ]+/, "", v) }
      if (v != "" && (v ~ fake || v ~ legacy)) next
      print $1 ":" ln }'
}

report() { # kind, base-to-strip, then `path:line` lines on stdin (runs in a pipeline: findings are kept in a file, not a variable)
  local kind="$1" base="$2" line
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    printf 'FINDING %s %s\n' "$kind" "${line#"$base"}" | tee -a "$FINDINGS_FILE"
  done
}

# scan_list LIST BASE: LIST holds NUL-separated file paths; BASE is stripped from the reported paths.
scan_list() {
  local list="$1" base="$2" id flags
  [ -s "$list" ] || return 0
  if [ "$CANARY_COUNT" -gt 0 ]; then
    xargs -0 -r grep -aHnF -f "$CANARY_FILE" -- < "$list" 2>/dev/null | locate | sort -u | report canary "$base"
  fi
  for id in "${PATTERN_IDS[@]}"; do
    flags="-IHnE"; [ "${PATTERN_ICASE[$id]:-0}" = 1 ] && flags="-IHnEi"
    xargs -0 -r grep ${flags}oZ -e "${PATTERNS[$id]}" -- < "$list" 2>/dev/null | tr '\0' '\001' | real_matches "$id" | sort -u | report "pattern:$id" "$base"
  done
}

scan_canary_only() { # DIR: the canary alone, over every file below DIR
  local dir="$1" base="$2"
  [ "$CANARY_COUNT" -gt 0 ] || return 0
  grep -raHnF -f "$CANARY_FILE" -- "$dir" 2>/dev/null | locate | sort -u | report canary "$base"
}

# ---- 1. working tree ---------------------------------------------------------------------------------------------------
build_exclusions() {
  local e
  printf '%s\n' '.git' 'node_modules' '.next' 'coverage' 'test-results' 'playwright-report' 'data'
  for e in "${EXCLUDES[@]+"${EXCLUDES[@]}"}"; do printf '%s\n' "${e#./}"; done
}
EXCLUDE_LIST="$WORK/exclude"; build_exclusions > "$EXCLUDE_LIST"

TREE_LIST="$WORK/tree.list"; : > "$TREE_LIST"
if git -C "$ROOT" rev-parse --show-toplevel >/dev/null 2>&1 && [ "$(git -C "$ROOT" rev-parse --show-toplevel)" = "$ROOT" ]; then
  MODE="git"
  git -C "$ROOT" ls-files -z --cached --others --exclude-standard > "$WORK/all.list"
else
  MODE="find"
  (cd "$ROOT" && find . -type f -print0 | sed -z 's#^\./##') > "$WORK/all.list"
fi
# Drop excluded top-level names and any --exclude path (exact path or directory prefix), keep regular files only.
while IFS= read -r -d '' rel; do
  skip=0
  while IFS= read -r ex; do
    case "$rel" in "$ex"|"$ex"/*) skip=1; break ;; esac
  done < "$EXCLUDE_LIST"
  [ "$skip" = 0 ] && [ -f "$ROOT/$rel" ] && [ ! -L "$ROOT/$rel" ] && printf '%s\0' "$ROOT/$rel" >> "$TREE_LIST"
done < "$WORK/all.list"
scan_list "$TREE_LIST" "$ROOT/"
TREE_COUNT=$(tr -cd '\0' < "$TREE_LIST" | wc -c)

# ---- 2. built .next ------------------------------------------------------------------------------------------------------
NEXT_NOTE="not scanned (--no-next)"
if [ "$NO_NEXT" = 0 ]; then
  if [ -d "$ROOT/.next" ]; then
    NEXT_NOTE="scanned"
    # the canary everywhere except the build cache
    NEXT_ALL="$WORK/next-all.list"; : > "$NEXT_ALL"
    find "$ROOT/.next" -path "$ROOT/.next/cache" -prune -o -type f -print0 > "$NEXT_ALL"
    if [ "$CANARY_COUNT" -gt 0 ] && [ -s "$NEXT_ALL" ]; then
      xargs -0 -r grep -aHnF -f "$CANARY_FILE" -- < "$NEXT_ALL" 2>/dev/null | locate | sort -u | report canary "$ROOT/"
    fi
    # client bundles: the generic patterns and the token variable name
    if [ -d "$ROOT/.next/static" ]; then
      CLIENT="$WORK/client.list"; find "$ROOT/.next/static" -type f -print0 > "$CLIENT"
      for id in "${PATTERN_IDS[@]}"; do
        flags="-IHnE"; [ "${PATTERN_ICASE[$id]:-0}" = 1 ] && flags="-IHnEi"
        xargs -0 -r grep ${flags}oZ -e "${PATTERNS[$id]}" -- < "$CLIENT" 2>/dev/null | tr '\0' '\001' | real_matches "$id" | sort -u | report "client-bundle:pattern:$id" "$ROOT/"
      done
      xargs -0 -r grep -aHnF -e "$TOKEN_ENV_NAME" -- < "$CLIENT" 2>/dev/null | locate | sort -u | report "client-bundle:env-name" "$ROOT/"
    else
      NEXT_NOTE="scanned (no .next/static client bundles present)"
    fi
  elif [ "$REQUIRE_NEXT" = 1 ]; then
    die "--require-next was given but $ROOT/.next does not exist (run the build first)"
  else
    NEXT_NOTE="absent (skipped)"
  fi
fi

# ---- 3. optional image tarball -------------------------------------------------------------------------------------------
TAR_NOTE="none"
extract_safe() { # TARFILE DEST: refuse unsafe member names, then extract without ownership or special permissions
  local file="$1" dest="$2"
  if tar -tf "$file" 2>/dev/null | grep -Eq '(^/|(^|/)\.\.(/|$))'; then return 1; fi
  tar -xf "$file" -C "$dest" --no-same-owner --no-same-permissions 2>/dev/null
}
for tarball in "${TARBALLS[@]+"${TARBALLS[@]}"}"; do
  TAR_DIR="$(mktemp -d "$WORK/tar.XXXXXX")"
  extract_safe "$tarball" "$TAR_DIR" || die "tarball is not a safe readable tar archive: $tarball"
  # `docker save` keeps each layer as a nested tar: extract those one level down, then drop the nested archives
  while IFS= read -r -d '' layer; do
    LAYER_DIR="${layer}.d"; mkdir -p "$LAYER_DIR"
    extract_safe "$layer" "$LAYER_DIR" || die "a layer inside the tarball is not a safe tar archive"
    rm -f "$layer"
  done < <(find "$TAR_DIR" -type f -name 'layer.tar' -print0)
  TAR_LIST="$WORK/tar.list"; find "$TAR_DIR" -type f -print0 > "$TAR_LIST"
  scan_list "$TAR_LIST" "$TAR_DIR/"
  TAR_NOTE="scanned ${#TARBALLS[@]}"
done

FINDINGS=$(wc -l < "$FINDINGS_FILE" | tr -d ' ')
printf 'scan-secrets: root mode=%s files=%s canaries=%s next=%s tarball=%s findings=%s\n' "$MODE" "$TREE_COUNT" "$CANARY_COUNT" "$NEXT_NOTE" "$TAR_NOTE" "$FINDINGS"
[ "$FINDINGS" -eq 0 ]
