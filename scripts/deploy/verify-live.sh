#!/usr/bin/env bash
# Verifies leaderboard.pickyour.ai after a GoDaddy static release activation.
# Supports optional Cloudflare Access service tokens (pre-launch) and direct-to-origin
# verification via --resolve when Access redirects unauthenticated requests.
#
# Usage: verify-live.sh <expected-sha> [base-url]
# Exits non-zero (and prints why) unless every check passes.
set -uo pipefail

SHA="${1:?expected sha}"
BASE="${2:-${PRODUCTION_URL:-https://leaderboard.pickyour.ai}}"
BASE="${BASE%/}"
if ! [[ "$SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "verify-live: expected a 40-char lowercase commit sha, got '$SHA'" >&2
  exit 1
fi
if ! [[ "$BASE" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]; then
  echo "verify-live: expected an https:// base URL without path, got '$BASE'" >&2
  exit 1
fi
HOST_PORT="${BASE#https://}"
HOST="${HOST_PORT%%:*}"
if [[ "$HOST_PORT" == *:* ]]; then
  PORT="${HOST_PORT##*:}"
else
  PORT="443"
fi
ORIGIN_IP="${GODADDY_HOST:-}"
ORIGIN_CONNECT_HOST="$ORIGIN_IP"
if [[ "$ORIGIN_IP" == *:* ]]; then
  ORIGIN_CONNECT_HOST="[$ORIGIN_IP]"
fi
ATTEMPTS="${VERIFY_ATTEMPTS:-12}"
SLEEP="${VERIFY_SLEEP:-5}"
UA="pickyour-leaderboard-verify/1.0 (+https://github.com/Pick-Your-AI/pick-your-ai-leaderboard)"
fail=0

TMPDIR_VERIFY="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_VERIFY"' EXIT

access_headers=()
if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  access_headers=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
elif [ -n "${CF_ACCESS_CLIENT_ID:-}" ] || [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  echo "verify-live: both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be set together" >&2
  exit 1
fi

extra_resolve=()
c() {
  curl -sS --proto '=https' --tlsv1.2 -A "$UA" \
    -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
    "${access_headers[@]}" "${extra_resolve[@]}" "$@"
}
# Extract only the final HTTP response header block (ignoring 1xx responses like 103 Early Hints)
# and normalize CRLF to LF.
final_headers() {
  tr -d '\r' | awk '/^HTTP\//{block=$0; next} {block=block "\n" $0} END{print block}'
}
http_status() {
  awk 'NR==1 {print $2}'
}
ok() { echo "  ok   $*"; }
bad() { echo "  FAIL $*"; fail=1; }
# A check the verifier could not complete: reported, not counted as proof or as failure.
warn() { echo "  WARN $*"; }

echo "Verifying $BASE serves commit $SHA"

# Detect Cloudflare Access interactive login redirect when no service token is provided.
if ! probe="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' --proto '=https' --tlsv1.2 -A "$UA" --max-time 15 "${access_headers[@]}" "$BASE/version.json?probe=$SHA")"; then
  probe="000 "
fi
probe_code="${probe%% *}"
probe_loc="${probe#* }"
if [ "$probe_code" = "302" ] && [[ "$probe_loc" == *".cloudflareaccess.com/"* ]]; then
  if [ "${#access_headers[@]}" -gt 0 ]; then
    bad "Cloudflare Access redirected despite service token headers (check Service Auth policy)"
  elif [ -n "$ORIGIN_IP" ]; then
    ok "Cloudflare Access gate active at edge (302 -> cloudflareaccess.com); verifying origin directly via $ORIGIN_IP"
    extra_resolve=(--connect-to "$HOST:$PORT:$ORIGIN_CONNECT_HOST:$PORT")
  else
    bad "Cloudflare Access redirected to login and neither service token nor GODADDY_HOST was set"
  fi
fi

# 1. version.json reports exact commit SHA, app identity, and revalidating cache policy.
live=""
vhdr=""
vcode=""
for i in $(seq 1 "$ATTEMPTS"); do
  rm -f "$TMPDIR_VERIFY/version.json"
  if raw_vhdr="$(c -o "$TMPDIR_VERIFY/version.json" -D - --max-time 15 "$BASE/version.json?v=$SHA-$(date +%s)-$i" 2>/dev/null)"; then
    vhdr="$(printf '%s\n' "$raw_vhdr" | final_headers)"
    vcode="$(printf '%s\n' "$vhdr" | http_status)"
    if [ "$vcode" = "200" ] && [ -s "$TMPDIR_VERIFY/version.json" ]; then
      live="$(python3 -I - "$TMPDIR_VERIFY/version.json" <<'PY' 2>/dev/null || true
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    v = json.load(fh)
if (
    isinstance(v, dict)
    and v.get("app") == "pick-your-ai-leaderboard"
    and isinstance(v.get("apiBase"), str) and v["apiBase"].strip()
    and type(v.get("controlsEnabled")) is bool
    and type(v.get("indexingAllowed")) is bool
):
    print(v.get("commit", ""))
PY
)"
    fi
  fi
  [ "$live" = "$SHA" ] && break
  echo "  ..   attempt $i: live commit '${live:-<none>}' (HTTP ${vcode:-000}), waiting ${SLEEP}s"
  sleep "$SLEEP"
done
[ "$live" = "$SHA" ] && ok "version.json commit = $SHA" || bad "version.json commit '${live:-<none>}' != $SHA"
grep -qi '^cache-control:.*no-cache' <<<"$vhdr" && ok "/version.json Cache-Control no-cache" || bad "/version.json missing Cache-Control no-cache"

# 2. Home page over HTTPS: 200, HTML, no-cache, composed security headers, embedded meta CSP.
rm -f "$TMPDIR_VERIFY/index.html"
if raw_hdr="$(c -o "$TMPDIR_VERIFY/index.html" -D - --max-time 15 "$BASE/?v=$SHA")"; then
  hdr="$(printf '%s\n' "$raw_hdr" | final_headers)"
  code="$(printf '%s\n' "$hdr" | http_status)"
else
  hdr=""
  code="000"
fi
[ "$code" = "200" ] && ok "GET / -> 200" || bad "GET / -> $code"
grep -qi '^content-type:[[:space:]]*text/html' <<<"$hdr" && ok "/ is text/html" || bad "/ content-type"
grep -qi '^cache-control:.*no-cache' <<<"$hdr" && ok "/ Cache-Control no-cache" || bad "/ missing Cache-Control no-cache"

csp_hdr="$(printf '%s\n' "$hdr" | grep -i '^content-security-policy:' | sed -E 's/^[^:]+:[[:space:]]*//' | sed -E 's/[[:space:]]+$//')"
if [ "$csp_hdr" = "frame-ancestors 'none'" ]; then
  ok "header Content-Security-Policy is header-only frame-ancestors 'none'"
else
  bad "unexpected Content-Security-Policy header '${csp_hdr:-<missing>}' (expected exact: frame-ancestors 'none')"
fi

grep -qi '^x-content-type-options:[[:space:]]*nosniff[[:space:]]*$' <<<"$hdr" && ok "header X-Content-Type-Options: nosniff" || bad "missing or weak X-Content-Type-Options"
grep -qi '^referrer-policy:[[:space:]]*no-referrer[[:space:]]*$' <<<"$hdr" && ok "header Referrer-Policy: no-referrer" || bad "missing or weak Referrer-Policy"
if python3 -I - "$hdr" <<'PY' >/dev/null 2>&1
import re, sys
hsts = [line.split(":", 1)[1].strip() for line in sys.argv[1].splitlines() if line.lower().startswith("strict-transport-security:")]
if len(hsts) != 1:
    raise SystemExit(1)
m = re.match(r"(?i)^max-age=([0-9]+)(?:\s*;.*)?$", hsts[0])
if not m or int(m.group(1)) < 31536000:
    raise SystemExit(1)
PY
then
  ok "header Strict-Transport-Security (max-age >= 31536000)"
else
  bad "missing or weak Strict-Transport-Security"
fi
grep -qi '^cross-origin-opener-policy:[[:space:]]*same-origin[[:space:]]*$' <<<"$hdr" && ok "header Cross-Origin-Opener-Policy: same-origin" || bad "missing or weak Cross-Origin-Opener-Policy"
grep -qi '^cross-origin-resource-policy:[[:space:]]*same-origin[[:space:]]*$' <<<"$hdr" && ok "header Cross-Origin-Resource-Policy: same-origin" || bad "missing or weak Cross-Origin-Resource-Policy"
if grep -qi '^x-powered-by:' <<<"$hdr"; then
  bad "unexpected X-Powered-By header present"
else
  ok "X-Powered-By unset"
fi

[ -s "$TMPDIR_VERIFY/index.html" ] && grep -q 'id="root"' "$TMPDIR_VERIFY/index.html" && ok "index.html has #root" || bad "index.html has no #root"
if [ -s "$TMPDIR_VERIFY/index.html" ] && [ -s "$TMPDIR_VERIFY/version.json" ] && python3 -I - "$TMPDIR_VERIFY/index.html" "$TMPDIR_VERIFY/version.json" <<'PY' >/dev/null 2>&1
from html.parser import HTMLParser
import json, sys
from urllib.parse import urlparse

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

class HeadMetaParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.csp = []
        self.robots = []
        self._in_head = False
        self._ignored = 0
    def handle_starttag(self, tag, attrs):
        lower = tag.lower()
        if lower == "head":
            self._in_head = True
            return
        if lower in ("noscript", "template"):
            self._ignored += 1
            return
        if not self._in_head or self._ignored > 0 or lower != "meta":
            return
        m = {k.lower(): (v or "") for k, v in attrs}
        if m.get("http-equiv", "").lower() == "content-security-policy":
            self.csp.append(m.get("content", ""))
        if m.get("name", "").lower() == "robots":
            self.robots.append(m.get("content", ""))
    def handle_endtag(self, tag):
        lower = tag.lower()
        if lower == "head":
            self._in_head = False
        elif lower in ("noscript", "template") and self._ignored > 0:
            self._ignored -= 1

with open(sys.argv[2], encoding="utf-8") as fh:
    v = json.load(fh)
p = HeadMetaParser()
with open(sys.argv[1], encoding="utf-8") as fh:
    p.feed(fh.read())
if len(p.csp) != 1:
    raise SystemExit(1)
directives = {}
for raw_part in p.csp[0].split(";"):
    part = raw_part.strip()
    if not part:
        continue
    tokens = part.split()
    name = tokens[0].lower()
    if name in directives:
        raise SystemExit(1)
    directives[name] = " ".join(tokens[1:])
api_base = v.get("apiBase", "")
connect_src = f"'self' https://{urlparse(api_base).netloc}" if api_base.startswith("https://") else "'self'"
if directives != {**required_csp, "connect-src": connect_src}:
    raise SystemExit(1)
has_noindex = any("noindex" in [t.strip().lower() for t in val.split(",")] for val in p.robots)
if has_noindex is not (not v["indexingAllowed"]):
    raise SystemExit(1)
PY
then
  ok "index.html preserves exact embedded meta CSP and robots meta matches version.json"
else
  bad "index.html embedded meta CSP or robots meta failed verification"
fi

# 3. Every asset referenced by index.html loads with 200 and immutable caching.
assets=""
if [ -s "$TMPDIR_VERIFY/index.html" ]; then
  assets="$(grep -oE '/assets/[^"'"'"' >)]+' "$TMPDIR_VERIFY/index.html" | sort -u || true)"
fi
if [ -z "$assets" ]; then
  bad "no /assets/ references in index.html"
else
  while IFS= read -r a; do
    [ -n "$a" ] || continue
    if raw_ah="$(c -o /dev/null -D - --max-time 15 "$BASE$a")"; then
      ah="$(printf '%s\n' "$raw_ah" | final_headers)"
      acode="$(printf '%s\n' "$ah" | http_status)"
    else
      ah=""
      acode="000"
    fi
    [ "$acode" = "200" ] && ok "GET $a -> 200" || bad "GET $a -> $acode"
    grep -qi '^cache-control:.*immutable' <<<"$ah" && ok "$a immutable cache" || bad "$a not served immutable"
  done <<<"$assets"
fi

# 4. program-directory.json loads with 200, no-cache, and valid schema.
rm -f "$TMPDIR_VERIFY/program-directory.json"
if raw_pdh="$(c -o "$TMPDIR_VERIFY/program-directory.json" -D - --max-time 15 "$BASE/program-directory.json?v=$SHA")"; then
  pdh="$(printf '%s\n' "$raw_pdh" | final_headers)"
  pdcode="$(printf '%s\n' "$pdh" | http_status)"
else
  pdh=""
  pdcode="000"
fi
[ "$pdcode" = "200" ] && ok "GET /program-directory.json -> 200" || bad "GET /program-directory.json -> $pdcode"
grep -qi '^cache-control:.*no-cache' <<<"$pdh" && ok "/program-directory.json Cache-Control no-cache" || bad "/program-directory.json missing Cache-Control no-cache"
if [ -s "$TMPDIR_VERIFY/program-directory.json" ] && python3 -I - "$TMPDIR_VERIFY/program-directory.json" <<'PY' >/dev/null 2>&1
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    pd = json.load(fh)
if not isinstance(pd, dict) or pd.get("schemaVersion") != "program-directory/v1":
    raise SystemExit(1)
if not isinstance(pd.get("programs"), list) or len(pd["programs"]) == 0:
    raise SystemExit(1)
PY
then
  ok "program-directory.json schema valid"
else
  bad "program-directory.json invalid"
fi

# 5. SPA deep links refresh to index.html (200 HTML, no-cache), including dot-containing project IDs.
for route in /leaderboards/pr_opened /contributors /contributions/example /activity /methodology /methodology/pr_opened /coverage /corrections /account /admin /live /start /programs/website /projects/research /projects/pickyour.ai /prototype; do
  rm -f "$TMPDIR_VERIFY/route.html"
  if raw_rhdr="$(c -o "$TMPDIR_VERIFY/route.html" -D - --max-time 15 "$BASE$route")"; then
    rhdr="$(printf '%s\n' "$raw_rhdr" | final_headers)"
    rcode="$(printf '%s\n' "$rhdr" | http_status)"
  else
    rhdr=""
    rcode="000"
  fi
  if [ "$rcode" = "200" ] && [ -s "$TMPDIR_VERIFY/route.html" ] && grep -q 'id="root"' "$TMPDIR_VERIFY/route.html" && grep -qi '^cache-control:.*no-cache' <<<"$rhdr"; then
    ok "deep link $route -> 200 SPA (no-cache)"
  else
    bad "deep link $route -> $rcode"
  fi
done

# 6. Missing assets and paths with file extensions return real 404 and are NOT cached immutable.
for missing in "/assets/does-not-exist-$SHA.js" "/does-not-exist-$SHA.json"; do
  if raw_mh="$(c -o /dev/null -D - --max-time 15 "$BASE$missing")"; then
    mh="$(printf '%s\n' "$raw_mh" | final_headers)"
    mcode="$(printf '%s\n' "$mh" | http_status)"
  else
    mh=""
    mcode="000"
  fi
  [ "$mcode" = "404" ] && ok "missing static path $missing -> 404" || bad "missing static path $missing -> $mcode (expected 404)"
  if grep -qi '^cache-control:.*immutable' <<<"$mh"; then
    bad "missing static path $missing unexpectedly served immutable Cache-Control"
  fi
done

# 7. Dotfiles blocked (403/404) and /.well-known preserved (404 when absent, never 403 or 200 SPA).
if ! htcode="$(c -o /dev/null -w '%{http_code}' --max-time 15 "$BASE/.htaccess")"; then
  htcode="000"
fi
if [ "$htcode" = "403" ] || [ "$htcode" = "404" ]; then
  ok "dotfile /.htaccess blocked ($htcode)"
else
  bad "dotfile /.htaccess returned $htcode (expected 403/404)"
fi

rm -f "$TMPDIR_VERIFY/wk"
if ! wk="$(c -o "$TMPDIR_VERIFY/wk" -w '%{http_code}' --max-time 15 "$BASE/.well-known/pyai-nonexistent")"; then
  wk="000"
fi
if [ "$wk" = "404" ] && ! grep -q 'id="root"' "$TMPDIR_VERIFY/wk" 2>/dev/null; then
  ok "/.well-known preserved and not rewritten to SPA (404)"
else
  bad "/.well-known returned $wk (expected 404 non-SPA; 403 would break AutoSSL)"
fi

# 8. Backend routes (/api/*, /controls/*, /webhooks/*) must never serve SPA HTML;
# directly against GoDaddy origin they must return 404 (case-insensitively).
for backend in /api/v1/health /API/v1/health /controls/auth/login /webhooks/github; do
  rm -f "$TMPDIR_VERIFY/backend"
  if ! bcode="$(c -o "$TMPDIR_VERIFY/backend" -w '%{http_code}' --max-time 15 "$BASE$backend")"; then
    bcode="000"
  fi
  if ! [[ "$bcode" =~ ^[1-5][0-9]{2}$ ]]; then
    bad "backend path $backend request failed (HTTP $bcode)"
  elif grep -q 'id="root"' "$TMPDIR_VERIFY/backend" 2>/dev/null; then
    bad "backend path $backend served SPA HTML ($bcode)"
  else
    ok "backend path $backend did not serve SPA HTML ($bcode)"
  fi
  if [ -n "$ORIGIN_IP" ]; then
    rm -f "$TMPDIR_VERIFY/origin-backend"
    if ! ocode="$(curl -sS -o "$TMPDIR_VERIFY/origin-backend" -w '%{http_code}' --proto '=https' --tlsv1.2 -A "$UA" --max-time 15 --connect-to "$HOST:$PORT:$ORIGIN_CONNECT_HOST:$PORT" "$BASE$backend")"; then
      ocode="000"
    fi
    if [ "$ocode" = "404" ] && ! grep -q 'id="root"' "$TMPDIR_VERIFY/origin-backend" 2>/dev/null; then
      ok "origin $backend -> $ocode (isolated from SPA)"
    else
      bad "origin $backend -> $ocode (expected 404 from .htaccess; any other status does not prove the rule is in place)"
    fi
  fi
done

# 9. Canonical redirects: HTTP -> HTTPS and www.leaderboard -> leaderboard.
http_resolve=()
if [ "${#extra_resolve[@]}" -gt 0 ] && [ -n "$ORIGIN_IP" ]; then
  http_resolve=(--connect-to "$HOST:80:$ORIGIN_CONNECT_HOST:80")
fi
if ! loc="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -A "$UA" --max-time 15 "${http_resolve[@]}" "http://$HOST/leaderboards")"; then
  loc="000 "
fi
[[ "$loc" == 30[18]\ https://$HOST/leaderboards ]] && ok "http -> https ($loc)" || bad "http redirect: $loc"

if [ -n "$ORIGIN_IP" ]; then
  if ! www_loc="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -A "$UA" --max-time 15 --connect-to "www.$HOST:80:$ORIGIN_CONNECT_HOST:80" "http://www.$HOST/leaderboards?x=1")"; then
    www_loc="000 "
  fi
  if [[ "$www_loc" == "301 https://$HOST/leaderboards?x=1" ]]; then
    ok "www -> canonical on origin ($www_loc)"
  elif [[ "$www_loc" == 403* ]]; then
    warn "www on origin blocked the verifier ($www_loc); the canonical redirect is not proven"
  else
    bad "www redirect on origin: $www_loc"
  fi
elif [ "${VERIFY_WWW:-0}" = "1" ]; then
  if ! www_loc="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' --proto '=https' --tlsv1.2 -A "$UA" --max-time 15 "https://www.$HOST/leaderboards?x=1")"; then
    www_loc="000 "
  fi
  [[ "$www_loc" == "301 https://$HOST/leaderboards?x=1" ]] && ok "www -> canonical ($www_loc)" || bad "www redirect: $www_loc"
fi

if [ "$fail" -ne 0 ]; then
  echo "Live verification FAILED"
  exit 1
fi
echo "Live verification passed for $SHA"
