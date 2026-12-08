#!/usr/bin/env bash
# Server-side release manager for leaderboard.pickyour.ai on GoDaddy cPanel shared hosting.
# Runs on the host over SSH: ssh pyai-leaderboard 'bash -s' -- <cmd> [args] < remote-release.sh
#
# Layout (strictly isolated from ~/public_html/pickyour.ai, ~/pickyour-releases,
# ~/public_html/voicedemo.pickyour.ai, and ~/voicedemo-releases):
#   ~/public_html/leaderboard.pickyour.ai/     live subdomain docroot
#   ~/leaderboard-releases/<sha>/              one immutable copy of dist/ per commit
#   ~/leaderboard-releases/.state/current      sha of the active release
#   ~/leaderboard-releases/.state/previous     sha that was active before it (rollback target)
#   ~/leaderboard-releases/.state/restore      sha live when the last activation began
#   ~/leaderboard-releases/.state/log          append-only activation log (UTC)
#   ~/leaderboard-releases/backups/            tarball of docroot taken before each activation
#
# Commands: prepare | finalize | validate | activate | restore | status | prune [keep]
set -euo pipefail
umask 022

DOCROOT="${PYAI_DOCROOT:-$HOME/public_html/leaderboard.pickyour.ai}"
RELEASES="$HOME/leaderboard-releases"
STATE="$RELEASES/.state"
BACKUPS="$RELEASES/backups"
LOCK="$RELEASES/.lock"
PRESERVE=(.well-known cgi-bin)

die() { echo "remote-release: $*" >&2; exit 1; }
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >>"$STATE/log"; echo "$*"; }
need_sha() { [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]] || die "expected a full 40-char commit sha, got '${1:-}'"; }

# Safety rails: refuse to touch anything outside the leaderboard subdomain docroot.
[[ "$DOCROOT" == "$HOME/public_html/leaderboard.pickyour.ai" ]] || die "unexpected docroot $DOCROOT"
[ -d "$DOCROOT" ] || die "docroot $DOCROOT does not exist (create leaderboard.pickyour.ai domain in cPanel first)"
mkdir -p "$STATE" "$BACKUPS"

# Serialize release operations on host even across concurrent workflows.
exec 9>"$LOCK"
flock -w 300 9 || die "timed out waiting for release lock"

sync_into_docroot() {
  local src="$1" mode ex=() p
  # --delay-updates stages every changed file and renames them all at the end, so the
  # docroot flips from old to new in one short burst; --delete-delay removes stale files
  # afterwards. Excluded paths (.well-known, cgi-bin) are never modified or deleted.
  # -rltc only (no -p/-g/-o): never copy the source dir's mode/group onto the docroot itself,
  # and compare by checksum so same-size files (e.g. version.json or index.html with equal-length
  # asset hashes) within the same 1-second mtime window are never skipped.
  # No process substitution: CloudLinux CageFS has no /dev/fd.
  for p in "${PRESERVE[@]}"; do ex+=("--exclude=/$p"); done
  mode="$(stat -c %a "$DOCROOT")"
  rsync -rltc --delete-delay --delay-updates "${ex[@]}" "$src/" "$DOCROOT/"
  [ "$(stat -c %a "$DOCROOT")" = "$mode" ] || chmod "$mode" "$DOCROOT"
}

backup_docroot() {
  local stamp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  tar -C "$DOCROOT" --exclude=./.well-known --exclude=./cgi-bin -czf "$BACKUPS/docroot-$stamp.tgz" .
  ls -1t "$BACKUPS"/docroot-*.tgz 2>/dev/null | tail -n +6 | xargs -r rm -f --
}

validate() {
  local sha="$1" dir="$RELEASES/$1"
  [ -d "$dir" ] || die "release $sha not found on host"

  local req
  for req in index.html .htaccess version.json program-directory.json; do
    [ ! -L "$dir/$req" ] && [ -f "$dir/$req" ] && [ -s "$dir/$req" ] || die "release $sha missing $req"
  done

  [ -d "$dir/assets" ] || die "release $sha missing assets/"
  local f has_js=0
  for f in "$dir"/assets/*.js; do
    if [ ! -L "$f" ] && [ -f "$f" ] && [ -s "$f" ]; then
      has_js=1
      break
    fi
  done
  [ "$has_js" -eq 1 ] || die "release $sha has no JS assets"

  # Every /assets/* reference in index.html must exist in the release.
  local refs ref
  refs="$(grep -oE '/assets/[^"'"'"' >]+' "$dir/index.html" | sort -u || true)"
  [ -n "$refs" ] || die "release $sha index.html references no /assets/ files"
  for ref in $refs; do
    [ ! -L "$dir$ref" ] && [ -f "$dir$ref" ] || die "index.html references missing $ref"
  done

  # Preserve Vite's embedded meta CSP and .htaccess header-only frame-ancestors CSP.
  grep -q 'http-equiv="Content-Security-Policy"' "$dir/index.html" || die "release $sha index.html missing embedded CSP meta tag"
  grep -q 'Header always set Content-Security-Policy "frame-ancestors '\''none'\''"' "$dir/.htaccess" || die "release $sha .htaccess missing header-only frame-ancestors CSP"

  python3 - "$dir/version.json" "$sha" "$dir/program-directory.json" <<'PY' || die "release $sha metadata validation failed"
import json, sys

with open(sys.argv[1], encoding="utf-8") as fh:
    v = json.load(fh)
assert v.get("app") == "pick-your-ai-leaderboard", f"unexpected app {v.get('app')}"
assert v.get("commit") == sys.argv[2], f"commit {v.get('commit')} != {sys.argv[2]}"
for k in ("builtAt", "version"):
    assert isinstance(v.get(k), str) and v[k].strip(), f"missing {k}"

with open(sys.argv[3], encoding="utf-8") as fh:
    pd = json.load(fh)
assert pd.get("schemaVersion") == "program-directory/v1", f"unexpected program-directory schema {pd.get('schemaVersion')}"
assert isinstance(pd.get("programs"), list) and len(pd["programs"]) > 0, "empty programs list"
PY
  echo "release $sha valid"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  prepare)
    need_sha "${1:-}"
    staging="$RELEASES/.incoming-$1"
    rm -rf "$staging"
    seed="$(cat "$STATE/current" 2>/dev/null || true)"
    if [ -n "$seed" ] && [ -d "$RELEASES/$seed" ]; then cp -a "$RELEASES/$seed" "$staging"; else mkdir -p "$staging"; fi
    echo "$staging"
    ;;
  finalize)
    need_sha "${1:-}"
    staging="$RELEASES/.incoming-$1"
    [ -d "$staging" ] || die "nothing staged for $1"
    rm -rf "${RELEASES:?}/$1"
    mv "$staging" "$RELEASES/$1"
    touch "$RELEASES/$1"
    echo "finalized $1"
    ;;
  validate)
    need_sha "${1:-}"; validate "$1"
    ;;
  activate)
    need_sha "${1:-}"; sha="$1"
    validate "$sha" >/dev/null
    cur="$(cat "$STATE/current" 2>/dev/null || true)"
    existed=()
    for p in "${PRESERVE[@]}"; do [ -e "$DOCROOT/$p" ] && existed+=("$p"); done
    echo "$cur" >"$STATE/restore"
    backup_docroot
    if [ "$cur" != "$sha" ]; then echo "$cur" >"$STATE/previous"; fi
    echo "$sha" >"$STATE/current"
    sync_into_docroot "$RELEASES/$sha"
    for p in "${existed[@]}"; do [ -e "$DOCROOT/$p" ] || die "preserved path $p missing after activation"; done
    log "activated $sha (was: ${cur:-none})"
    ;;
  restore)
    target="$(cat "$STATE/restore" 2>/dev/null || true)"
    failed="$(cat "$STATE/current" 2>/dev/null || true)"
    existed=()
    for p in "${PRESERVE[@]}"; do [ -e "$DOCROOT/$p" ] && existed+=("$p"); done
    if [ -n "$target" ] && [ -d "$RELEASES/$target" ]; then
      validate "$target" >/dev/null
      sync_into_docroot "$RELEASES/$target"
      echo "$target" >"$STATE/current"
      for p in "${existed[@]}"; do [ -e "$DOCROOT/$p" ] || die "preserved path $p missing after restore"; done
      log "restored $target (replacing ${failed:-none})"
    else
      empty="$RELEASES/.empty"
      rm -rf "$empty"; mkdir -m 755 "$empty"
      sync_into_docroot "$empty"
      rmdir "$empty"
      : >"$STATE/current"
      for p in "${existed[@]}"; do [ -e "$DOCROOT/$p" ] || die "preserved path $p missing after restore"; done
      log "restored empty docroot (nothing was live before; replaced ${failed:-none})"
    fi
    ;;
  status)
    echo "current=$(cat "$STATE/current" 2>/dev/null || true)"
    echo "previous=$(cat "$STATE/previous" 2>/dev/null || true)"
    echo "restore=$(cat "$STATE/restore" 2>/dev/null || true)"
    echo "releases:"; ls -1t "$RELEASES" | grep -E '^[0-9a-f]{40}$' || true
    echo "docroot:"; ls -A "$DOCROOT"
    ;;
  prune)
    keep="${1:-5}"
    [[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "keep must be a positive integer, got '$keep'"
    cur="$(cat "$STATE/current" 2>/dev/null || true)"
    prev="$(cat "$STATE/previous" 2>/dev/null || true)"
    rest="$(cat "$STATE/restore" 2>/dev/null || true)"
    rm -rf "$RELEASES"/.incoming-*
    n=0
    for r in $(ls -1t "$RELEASES" | grep -E '^[0-9a-f]{40}$' || true); do
      n=$((n + 1))
      if [ "$n" -le "$keep" ] || [ "$r" = "$cur" ] || [ "$r" = "$prev" ] || [ "$r" = "$rest" ]; then continue; fi
      rm -rf "${RELEASES:?}/$r"
      log "pruned $r"
    done
    ;;
  *)
    die "unknown command '$cmd' (prepare|finalize|validate|activate|restore|status|prune)"
    ;;
esac
