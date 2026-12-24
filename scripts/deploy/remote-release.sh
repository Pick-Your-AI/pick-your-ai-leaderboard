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
#   ~/leaderboard-releases/.state/live_build   inode of the release dir now serving the docroot
#   ~/leaderboard-releases/.state/activating   sha currently being synced into docroot (transient)
#   ~/leaderboard-releases/.state/log          append-only activation log (UTC)
#   ~/leaderboard-releases/backups/            tarball of docroot taken before each activation
#   ~/.deploy.lock                           shared GoDaddy host deploy lock (acquired first)
#   ~/leaderboard-releases/.lock               leaderboard app release lock (acquired second)
#
# Commands: prepare | finalize | validate | activate | restore [expected_sha] | status | prune [keep]
set -euo pipefail
umask 022

DOCROOT="${PYAI_DOCROOT:-$HOME/public_html/leaderboard.pickyour.ai}"
RELEASES="$HOME/leaderboard-releases"
STATE="$RELEASES/.state"
BACKUPS="$RELEASES/backups"
HOST_LOCK="$HOME/.deploy.lock"
LOCK="$RELEASES/.lock"
PRESERVE=(.well-known cgi-bin)

die() { echo "remote-release: $*" >&2; exit 1; }
log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $*" >>"$STATE/log"; echo "$*"; }
need_sha() { [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]] || die "expected a full 40-char commit sha, got '${1:-}'"; }

# Safety rails: refuse to touch anything outside the real leaderboard subdomain docroot.
[[ "$DOCROOT" == "$HOME/public_html/leaderboard.pickyour.ai" ]] || die "unexpected docroot $DOCROOT"
[ ! -L "$HOME/public_html" ] && [ -d "$HOME/public_html" ] || die "public_html $HOME/public_html is missing or a symlink"
[ ! -L "$DOCROOT" ] && [ -d "$DOCROOT" ] || die "docroot $DOCROOT does not exist or is a symlink (create leaderboard.pickyour.ai domain in cPanel first)"
expected_real_docroot="$(realpath "$HOME/public_html")/leaderboard.pickyour.ai"
actual_real_docroot="$(realpath "$DOCROOT")"
[[ "$actual_real_docroot" == "$expected_real_docroot" ]] || die "canonical docroot mismatch ($actual_real_docroot != $expected_real_docroot)"
# Serialize release operations across all sites on this GoDaddy host (HOST_LOCK first)
# and within leaderboard (LOCK second); `status` stays lock-free.
acquire_locks() {
  exec 8>"$HOST_LOCK"
  flock -w 300 8 || die "timed out waiting for host deploy lock"
  mkdir -p "$STATE" "$BACKUPS"
  exec 9>"$LOCK"
  flock -w 300 9 || die "timed out waiting for release lock"
}

sync_into_docroot() {
  local src="$1" mode ex=() p
  # --delay-updates stages every changed file and renames them all at the end, so the
  # docroot flips from old to new in one short burst; --delete-delay removes stale files
  # afterwards. Excluded paths (.well-known, cgi-bin) are never modified or deleted.
  # -rtc --no-links (no -l/-p/-g/-o): never copy symlinks or source dir mode/group onto
  # docroot, and compare by checksum so equal-size files within the same 1-second mtime
  # window (e.g. version.json or index.html) are never skipped.
  # No process substitution: CloudLinux CageFS has no /dev/fd.
  for p in "${PRESERVE[@]}"; do ex+=("--exclude=/$p"); done
  mode="$(stat -c %a "$DOCROOT")"
  rsync -rtc --no-links --delete-delay --delay-updates "${ex[@]}" "$src/" "$DOCROOT/"
  [ "$(stat -c %a "$DOCROOT")" = "$mode" ] || chmod "$mode" "$DOCROOT"
}

backup_docroot() {
  local stamp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  tar -C "$DOCROOT" --exclude=./.well-known --exclude=./cgi-bin -czf "$BACKUPS/docroot-${stamp}-$$.tgz" .
  ls -1t "$BACKUPS"/docroot-*.tgz 2>/dev/null | tail -n +6 | xargs -d '\n' -r rm -f --
}

# Identify one physical release directory. mv within $RELEASES keeps the inode, so this follows a
# build when finalize moves it to .replaced-<sha> and when restore moves it back.
release_id() { stat -c %i "$1" 2>/dev/null || true; }
mark_live() {
  if [ -n "${1:-}" ] && [ ! -L "$RELEASES/$1" ] && [ -d "$RELEASES/$1" ]; then
    release_id "$RELEASES/$1" >"$STATE/live_build"
  else
    rm -f "$STATE/live_build"
  fi
}

# validate_dir <dir> <sha> [restore]
# "restore" also accepts a release built before version.json gained apiBase/controlsEnabled/
# indexingAllowed, so auto-restore can still put back a build that was live before this script.
validate_dir() {
  local dir="$1" sha="$2" mode="${3:-strict}"
  [ ! -L "$dir" ] && [ -d "$dir" ] || die "release $sha not found on host"

  python3 -I - "$dir" "$sha" "$mode" <<'PY' || die "release $sha validation failed"
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import stat
import sys
from urllib.parse import urlparse

root = Path(sys.argv[1])
sha = sys.argv[2]
validation_mode = sys.argv[3] if len(sys.argv) > 3 else "strict"
asset_ref_re = re.compile(r"""/assets/[^"' >)]+""")
required_csp = {
    "default-src": "'none'",
    "script-src": "'self'",
    "script-src-attr": "'none'",
    "style-src": "'self'",
    "img-src": "'none'",
    "font-src": "'self'",
    "object-src": "'none'",
    "base-uri": "'none'",
    "form-action": "'self'",
    "frame-src": "'none'",
    "worker-src": "'none'",
}

if root.is_symlink() or not root.is_dir():
    raise SystemExit("release directory is missing or a symlink")

files = {}
for path in sorted(root.rglob("*")):
    rel = path.relative_to(root)
    rel_posix = rel.as_posix()
    mode = path.lstat().st_mode
    if any(part.startswith(".") for part in rel.parts) and rel_posix != ".htaccess":
        raise SystemExit(f"unexpected hidden entry in release: {rel_posix}")
    if stat.S_ISREG(mode):
        files[rel_posix] = path
    elif not stat.S_ISDIR(mode):
        raise SystemExit(f"non-regular entry in release (symlinks forbidden): {rel_posix}")

for req in ("index.html", ".htaccess", "version.json", "program-directory.json"):
    if req not in files or files[req].stat().st_size == 0:
        raise SystemExit(f"missing or empty required file: {req}")

js_assets = [
    p for p, path in files.items()
    if p.startswith("assets/") and p.endswith(".js") and path.stat().st_size > 0
]
if not js_assets:
    raise SystemExit("release has no non-empty JS assets in assets/")

index_html = files["index.html"].read_text(encoding="utf-8")

v = json.loads(files["version.json"].read_text(encoding="utf-8"))
if not isinstance(v, dict):
    raise SystemExit("version.json must be a JSON object")
legacy = validation_mode == "restore" and not any(k in v for k in ("apiBase", "controlsEnabled", "indexingAllowed"))


class DocumentMetaParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.csp_values = []
        self.robots_values = []
        self._in_head = False
        self._ignored_depth = 0

    def handle_starttag(self, tag, attrs):
        lower = tag.lower()
        if lower == "head":
            self._in_head = True
            return
        if lower in ("noscript", "template"):
            self._ignored_depth += 1
            return
        if not self._in_head or self._ignored_depth > 0 or lower != "meta":
            return
        attr_map = {k.lower(): (v or "") for k, v in attrs}
        if attr_map.get("http-equiv", "").lower() == "content-security-policy":
            self.csp_values.append(attr_map.get("content", ""))
        if attr_map.get("name", "").lower() == "robots":
            self.robots_values.append(attr_map.get("content", ""))

    def handle_endtag(self, tag):
        lower = tag.lower()
        if lower == "head":
            self._in_head = False
        elif lower in ("noscript", "template") and self._ignored_depth > 0:
            self._ignored_depth -= 1


parser = DocumentMetaParser()
parser.feed(index_html)
if legacy:
    if not any("default-src 'none'" in val for val in parser.csp_values):
        raise SystemExit("index.html missing valid embedded Content-Security-Policy meta tag")
elif len(parser.csp_values) != 1:
    raise SystemExit(f"index.html must contain exactly one <head> Content-Security-Policy meta tag, found {len(parser.csp_values)}")

raw_refs = sorted(set(asset_ref_re.findall(index_html)))
if not raw_refs:
    raise SystemExit("index.html references no /assets/ files")
for ref in raw_refs:
    clean = ref.split("?", 1)[0].split("#", 1)[0].lstrip("/")
    parts = Path(clean).parts
    if not clean or ".." in parts or "." in parts:
        raise SystemExit(f"unsafe asset reference in index.html: {ref}")
    if clean not in files:
        raise SystemExit(f"index.html references missing asset: {ref}")

htaccess_lines = [
    " ".join(line.strip().split())
    for line in files[".htaccess"].read_text(encoding="utf-8").splitlines()
    if line.strip() and not line.strip().startswith("#")
]
csp_headers = [
    line for line in htaccess_lines
    if re.match(r"^header\s+", line, re.IGNORECASE) and "content-security-policy" in line.lower()
]
if csp_headers != ['Header always set Content-Security-Policy "frame-ancestors \'none\'"']:
    raise SystemExit(f".htaccess must contain only header-only frame-ancestors CSP, found: {csp_headers}")
if "RewriteRule ^(api|controls|webhooks)(/|$) - [NC,R=404,L]" not in htaccess_lines:
    raise SystemExit(".htaccess missing active case-insensitive backend 404 isolation rule")

if v.get("app") != "pick-your-ai-leaderboard":
    raise SystemExit(f"unexpected app {v.get('app')}")
if v.get("commit") != sha:
    raise SystemExit(f"commit {v.get('commit')} != {sha}")
for k in ("builtAt", "version") if legacy else ("builtAt", "version", "apiBase"):
    if not isinstance(v.get(k), str) or not v[k].strip():
        raise SystemExit(f"missing {k}")
for k in () if legacy else ("controlsEnabled", "indexingAllowed"):
    if type(v.get(k)) is not bool:
        raise SystemExit(f"{k} must be boolean")

directives = {}
for raw_part in ("" if legacy else parser.csp_values[0]).split(";"):
    part = raw_part.strip()
    if not part:
        continue
    tokens = part.split()
    name = tokens[0].lower()
    if name in directives:
        raise SystemExit(f"duplicate CSP directive {name}")
    directives[name] = " ".join(tokens[1:])
api_base = "" if legacy else v["apiBase"]
if api_base.startswith("https://"):
    parsed = urlparse(api_base)
    if not parsed.hostname:
        raise SystemExit(f"invalid HTTPS apiBase {api_base}")
    connect_src = f"'self' https://{parsed.netloc}"
else:
    connect_src = "'self'"
if not legacy and directives != {**required_csp, "connect-src": connect_src}:
    raise SystemExit("index.html embedded Content-Security-Policy meta directives do not match expected production policy")

has_noindex = any(
    "noindex" in [token.strip().lower() for token in val.split(",")]
    for val in parser.robots_values
)
if not legacy and v["indexingAllowed"] and has_noindex:
    raise SystemExit("index.html has robots noindex while indexingAllowed=true")
if not legacy and not v["indexingAllowed"] and not has_noindex:
    raise SystemExit("index.html missing robots noindex while indexingAllowed=false")

pd = json.loads(files["program-directory.json"].read_text(encoding="utf-8"))
if not isinstance(pd, dict) or pd.get("schemaVersion") != "program-directory/v1":
    raise SystemExit(f"unexpected program-directory schema {pd.get('schemaVersion') if isinstance(pd, dict) else type(pd)}")
if not isinstance(pd.get("programs"), list) or len(pd["programs"]) == 0:
    raise SystemExit("empty programs list")
PY
}

validate() {
  validate_dir "$RELEASES/$1" "$1"
  echo "release $1 valid"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  prepare)
    need_sha "${1:-}"
    acquire_locks
    staging="$RELEASES/.incoming-$1"
    rm -rf "$staging"
    seed="$(cat "$STATE/current" 2>/dev/null || true)"
    if [[ "$seed" =~ ^[0-9a-f]{40}$ ]] && [ ! -L "$RELEASES/$seed" ] && [ -d "$RELEASES/$seed" ]; then
      cp -a "$RELEASES/$seed" "$staging"
    else
      mkdir -p "$staging"
    fi
    # Refresh staging mtime so a concurrent prune cannot delete an active upload seeded from an old release.
    touch "$staging"
    echo "$staging"
    ;;
  finalize)
    need_sha "${1:-}"
    acquire_locks
    sha="$1"
    staging="$RELEASES/.incoming-$sha"
    [ ! -L "$staging" ] && [ -d "$staging" ] || die "nothing staged for $sha"
    # Validate staging before replacing any retained release on disk.
    validate_dir "$staging" "$sha"
    cur="$(cat "$STATE/current" 2>/dev/null || true)"
    live_id="$(cat "$STATE/live_build" 2>/dev/null || true)"
    old_backup="$RELEASES/.replacing-$sha-$$"
    old_id=""
    rm -rf "$old_backup"
    if [ -e "$RELEASES/$sha" ]; then
      old_id="$(release_id "$RELEASES/$sha")"
      mv "$RELEASES/$sha" "$old_backup"
    fi
    mv "$staging" "$RELEASES/$sha"
    if [ -e "$old_backup" ]; then
      keep_old=0
      if [ "$cur" = "$sha" ] && [ ! -L "$old_backup" ] && [ -d "$old_backup" ]; then
        if [ -n "$live_id" ]; then
          # Keep the build being replaced only if it is the one serving the site. A rebuild that was
          # finalized but never activated is dropped, and the live build already in .replaced-$sha stays.
          [ "$old_id" = "$live_id" ] && keep_old=1
        elif [ ! -e "$RELEASES/.replaced-$sha" ]; then
          # No live_build record yet (state written by an older version of this script).
          keep_old=1
        fi
      fi
      if [ "$keep_old" = 1 ]; then
        # Preserve the currently live build so auto-restore can revert a broken rebuild of the same SHA.
        rm -rf "${RELEASES:?}/.replaced-$sha"
        mv "$old_backup" "$RELEASES/.replaced-$sha"
      else
        rm -rf "$old_backup"
      fi
    fi
    touch "$RELEASES/$sha"
    echo "finalized $sha"
    ;;
  validate)
    need_sha "${1:-}"
    acquire_locks
    validate "$1"
    ;;
  activate)
    need_sha "${1:-}"; sha="$1"
    acquire_locks
    validate "$sha" >/dev/null
    cur="$(cat "$STATE/current" 2>/dev/null || true)"
    prev="$(cat "$STATE/previous" 2>/dev/null || true)"
    existed=()
    for p in "${PRESERVE[@]}"; do
      if [ -e "$DOCROOT/$p" ]; then
        existed+=("$p")
      fi
    done
    backup_docroot
    restore_target="$cur"
    live_id="$(cat "$STATE/live_build" 2>/dev/null || true)"
    if [ "$cur" = "$sha" ] && [ -n "$live_id" ] && [ "$(release_id "$RELEASES/$sha")" = "$live_id" ]; then
      # Re-activating the build that is already live: restoring means keeping it.
      restore_target="$sha"
    elif [ "$cur" = "$sha" ] && [ ! -L "$RELEASES/.replaced-$sha" ] && [ -d "$RELEASES/.replaced-$sha" ]; then
      restore_target=".replaced-$sha"
    fi
    echo "$restore_target" >"$STATE/restore"
    echo "$prev" >"$STATE/restore_previous"
    echo "$sha" >"$STATE/activating"
    sync_into_docroot "$RELEASES/$sha"
    if [ "$cur" != "$sha" ]; then echo "$cur" >"$STATE/previous"; fi
    echo "$sha" >"$STATE/current"
    mark_live "$sha"
    rm -f "$STATE/activating"
    for p in "${existed[@]}"; do [ -e "$DOCROOT/$p" ] || die "preserved path $p missing after activation"; done
    log "activated $sha (was: ${cur:-none})"
    ;;
  restore)
    acquire_locks
    expected_failed="${1:-}"
    phase="${2:-any}"
    if [ -n "$expected_failed" ]; then need_sha "$expected_failed"; fi
    case "$phase" in
      any|activating|activated) ;;
      *) die "invalid restore phase '$phase' (expected any|activating|activated)" ;;
    esac
    target="$(cat "$STATE/restore" 2>/dev/null || true)"
    failed="$(cat "$STATE/current" 2>/dev/null || true)"
    activating="$(cat "$STATE/activating" 2>/dev/null || true)"
    if [ -n "$expected_failed" ]; then
      if [ "$phase" = "activating" ] && [ "$activating" != "$expected_failed" ]; then
        log "skipped restore for $expected_failed (activation did not reach sync; current=${failed:-none})"
        exit 0
      elif [ "$phase" = "activated" ] && [ "$failed" != "$expected_failed" ]; then
        log "skipped restore for $expected_failed (not current release; current=${failed:-none})"
        exit 0
      elif [ "$phase" = "any" ] && [ "$activating" != "$expected_failed" ] && [ "$failed" != "$expected_failed" ]; then
        log "skipped restore for $expected_failed (docroot was not modified; current=${failed:-none})"
        exit 0
      fi
    fi
    existed=()
    for p in "${PRESERVE[@]}"; do
      if [ -e "$DOCROOT/$p" ]; then
        existed+=("$p")
      fi
    done
    if [ -z "$target" ]; then
      empty="$RELEASES/.empty-$$"
      rm -rf "$empty"; mkdir -m 755 "$empty"
      sync_into_docroot "$empty"
      rmdir "$empty"
      : >"$STATE/current"
      mark_live ""
      if [ -f "$STATE/restore_previous" ]; then
        cp "$STATE/restore_previous" "$STATE/previous"
      fi
      rm -f "$STATE/activating"
      for p in "${existed[@]}"; do [ -e "$DOCROOT/$p" ] || die "preserved path $p missing after restore"; done
      log "restored empty docroot (nothing was live before; replaced ${failed:-${activating:-none}})"
    else
      if ! [[ "$target" =~ ^[0-9a-f]{40}$ || "$target" =~ ^\.replaced-[0-9a-f]{40}$ ]]; then
        die "invalid restore target '$target'; refusing to wipe docroot"
      fi
      target_sha="${target#.replaced-}"
      if [ -L "$RELEASES/$target" ] || [ ! -d "$RELEASES/$target" ]; then
        die "restore target $target missing from $RELEASES; refusing to wipe docroot"
      fi
      validate_dir "$RELEASES/$target" "$target_sha" restore
      sync_into_docroot "$RELEASES/$target"
      if [[ "$target" == .replaced-* ]]; then
        rm -rf "${RELEASES:?}/$target_sha"
        mv "$RELEASES/$target" "$RELEASES/$target_sha"
        echo "$target_sha" >"$STATE/restore"
      fi
      echo "$target_sha" >"$STATE/current"
      mark_live "$target_sha"
      if [ -f "$STATE/restore_previous" ]; then
        cp "$STATE/restore_previous" "$STATE/previous"
      fi
      rm -f "$STATE/activating"
      for p in "${existed[@]}"; do [ -e "$DOCROOT/$p" ] || die "preserved path $p missing after restore"; done
      log "restored $target_sha (replacing ${failed:-${activating:-none}})"
    fi
    ;;
  status)
    echo "current=$(cat "$STATE/current" 2>/dev/null || true)"
    echo "previous=$(cat "$STATE/previous" 2>/dev/null || true)"
    echo "restore=$(cat "$STATE/restore" 2>/dev/null || true)"
    echo "activating=$(cat "$STATE/activating" 2>/dev/null || true)"
    echo "releases:"
    if [ -d "$RELEASES" ]; then
      ls -1t "$RELEASES" | grep -E '^[0-9a-f]{40}$' || true
    fi
    echo "docroot:"; ls -A "$DOCROOT"
    ;;
  prune)
    acquire_locks
    keep="${1:-5}"
    [[ "$keep" =~ ^[1-9][0-9]*$ ]] || die "keep must be a positive integer, got '$keep'"
    cur="$(cat "$STATE/current" 2>/dev/null || true)"
    prev="$(cat "$STATE/previous" 2>/dev/null || true)"
    rest="$(cat "$STATE/restore" 2>/dev/null || true)"
    rest_sha="${rest#.replaced-}"
    act="$(cat "$STATE/activating" 2>/dev/null || true)"
    # Only prune abandoned staging directories older than 60 minutes to avoid colliding with an active upload.
    find "$RELEASES" -maxdepth 1 -name '.incoming-*' -mmin +60 -exec rm -rf -- {} +
    for rep in "$RELEASES"/.replaced-*; do
      [ -e "$rep" ] || continue
      if [ "$(basename "$rep")" != "$rest" ]; then
        rm -rf -- "$rep"
      fi
    done
    n=0
    for r in $(ls -1t "$RELEASES" | grep -E '^[0-9a-f]{40}$' || true); do
      n=$((n + 1))
      if [ "$n" -le "$keep" ] || [ "$r" = "$cur" ] || [ "$r" = "$prev" ] || [ "$r" = "$rest" ] || [ "$r" = "$rest_sha" ] || [ "$r" = "$act" ]; then
        continue
      fi
      rm -rf "${RELEASES:?}/$r"
      log "pruned $r"
    done
    ;;
  *)
    die "unknown command '$cmd' (prepare|finalize|validate|activate|restore|status|prune)"
    ;;
esac
