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
HOST="${BASE#https://}"
ORIGIN_IP="${GODADDY_HOST:-}"
ATTEMPTS="${VERIFY_ATTEMPTS:-12}"
SLEEP="${VERIFY_SLEEP:-5}"
UA="pickyour-leaderboard-verify/1.0 (+https://github.com/Pick-Your-AI/pick-your-ai-leaderboard)"
fail=0

TMPDIR_VERIFY="$(mktemp -d)"
trap 'rm -rf "$TMPDIR_VERIFY"' EXIT

access_headers=()
if [ -n "${CF_ACCESS_CLIENT_ID:-}" ] && [ -n "${CF_ACCESS_CLIENT_SECRET:-}" ]; then
  access_headers=(-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET")
fi

extra_resolve=()
c() {
  curl -sS --proto '=https' --tlsv1.2 -A "$UA" \
    -H 'Cache-Control: no-cache' -H 'Pragma: no-cache' \
    "${access_headers[@]}" "${extra_resolve[@]}" "$@"
}
ok() { echo "  ok   $*"; }
bad() { echo "  FAIL $*"; fail=1; }

echo "Verifying $BASE serves commit $SHA"

# Detect Cloudflare Access interactive login redirect when no service token is provided.
probe="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' --proto '=https' --tlsv1.2 -A "$UA" --max-time 15 "${access_headers[@]}" "$BASE/version.json?probe=$SHA")"
probe_code="${probe%% *}"
probe_loc="${probe#* }"
if [ "$probe_code" = "302" ] && [[ "$probe_loc" == *".cloudflareaccess.com/"* ]]; then
  if [ "${#access_headers[@]}" -gt 0 ]; then
    bad "Cloudflare Access redirected despite service token headers (check Service Auth policy)"
  elif [ -n "$ORIGIN_IP" ]; then
    ok "Cloudflare Access gate active at edge (302 -> cloudflareaccess.com); verifying origin directly via $ORIGIN_IP"
    extra_resolve=(--resolve "$HOST:443:$ORIGIN_IP")
  else
    bad "Cloudflare Access redirected to login and neither service token nor GODADDY_HOST was set"
  fi
fi

# 1. version.json reports exact commit SHA, app identity, and revalidating cache policy.
live=""
vhdr=""
for i in $(seq 1 "$ATTEMPTS"); do
  vhdr="$(c -o "$TMPDIR_VERIFY/version.json" -D - --max-time 15 "$BASE/version.json?v=$SHA-$(date +%s)-$i" 2>/dev/null || true)"
  live="$(python3 - "$TMPDIR_VERIFY/version.json" <<'PY' 2>/dev/null || true
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    v = json.load(fh)
if v.get("app") == "pick-your-ai-leaderboard":
    print(v.get("commit", ""))
PY
)"
  [ "$live" = "$SHA" ] && break
  echo "  ..   attempt $i: live commit '${live:-<none>}', waiting ${SLEEP}s"
  sleep "$SLEEP"
done
[ "$live" = "$SHA" ] && ok "version.json commit = $SHA" || bad "version.json commit '${live:-<none>}' != $SHA"
grep -qi '^cache-control:.*no-cache' <<<"$vhdr" && ok "/version.json Cache-Control no-cache" || bad "/version.json missing Cache-Control no-cache"

# 2. Home page over HTTPS: 200, HTML, no-cache, composed security headers, embedded meta CSP.
hdr="$(c -o "$TMPDIR_VERIFY/index.html" -D - --max-time 15 "$BASE/?v=$SHA")"
code="$(printf '%s' "$hdr" | head -1 | awk '{print $2}')"
[ "$code" = "200" ] && ok "GET / -> 200" || bad "GET / -> $code"
grep -qi '^content-type: text/html' <<<"$hdr" && ok "/ is text/html" || bad "/ content-type"
grep -qi '^cache-control:.*no-cache' <<<"$hdr" && ok "/ Cache-Control no-cache" || bad "/ missing Cache-Control no-cache"

csp_hdr="$(printf '%s\n' "$hdr" | tr -d '\r' | grep -i '^content-security-policy:' | sed -E 's/^[^:]+:[[:space:]]*//')"
if [ "$csp_hdr" = "frame-ancestors 'none'" ]; then
  ok "header Content-Security-Policy is header-only frame-ancestors 'none'"
else
  bad "unexpected Content-Security-Policy header '${csp_hdr:-<missing>}' (expected exact: frame-ancestors 'none')"
fi

grep -qi '^x-content-type-options:[[:space:]]*nosniff' <<<"$hdr" && ok "header X-Content-Type-Options: nosniff" || bad "missing X-Content-Type-Options: nosniff"
grep -qi '^referrer-policy:[[:space:]]*no-referrer' <<<"$hdr" && ok "header Referrer-Policy: no-referrer" || bad "missing Referrer-Policy: no-referrer"
grep -qi '^strict-transport-security:[[:space:]]*max-age=31536000' <<<"$hdr" && ok "header Strict-Transport-Security" || bad "missing Strict-Transport-Security"
grep -qi '^cross-origin-opener-policy:[[:space:]]*same-origin' <<<"$hdr" && ok "header Cross-Origin-Opener-Policy: same-origin" || bad "missing Cross-Origin-Opener-Policy"
grep -qi '^cross-origin-resource-policy:[[:space:]]*same-origin' <<<"$hdr" && ok "header Cross-Origin-Resource-Policy: same-origin" || bad "missing Cross-Origin-Resource-Policy"
if grep -qi '^x-powered-by:' <<<"$hdr"; then
  bad "unexpected X-Powered-By header present"
else
  ok "X-Powered-By unset"
fi

grep -q 'id="root"' "$TMPDIR_VERIFY/index.html" && ok "index.html has #root" || bad "index.html has no #root"
grep -q 'http-equiv="Content-Security-Policy"' "$TMPDIR_VERIFY/index.html" && ok "index.html preserves embedded meta CSP" || bad "index.html missing embedded meta CSP"

# 3. Every asset referenced by index.html loads with 200 and immutable caching.
assets="$(grep -oE '/assets/[^"'"'"' >]+' "$TMPDIR_VERIFY/index.html" | sort -u)"
[ -n "$assets" ] || bad "no /assets/ references in index.html"
for a in $assets; do
  ah="$(c -o /dev/null -D - --max-time 15 "$BASE$a")"
  acode="$(printf '%s' "$ah" | head -1 | awk '{print $2}')"
  [ "$acode" = "200" ] && ok "GET $a -> 200" || bad "GET $a -> $acode"
  grep -qi '^cache-control:.*immutable' <<<"$ah" && ok "$a immutable cache" || bad "$a not served immutable"
done

# 4. program-directory.json loads with 200, no-cache, and valid schema.
pdh="$(c -o "$TMPDIR_VERIFY/program-directory.json" -D - --max-time 15 "$BASE/program-directory.json?v=$SHA")"
pdcode="$(printf '%s' "$pdh" | head -1 | awk '{print $2}')"
[ "$pdcode" = "200" ] && ok "GET /program-directory.json -> 200" || bad "GET /program-directory.json -> $pdcode"
grep -qi '^cache-control:.*no-cache' <<<"$pdh" && ok "/program-directory.json Cache-Control no-cache" || bad "/program-directory.json missing Cache-Control no-cache"
python3 - "$TMPDIR_VERIFY/program-directory.json" <<'PY' >/dev/null 2>&1 && ok "program-directory.json schema valid" || bad "program-directory.json invalid"
import json, sys
with open(sys.argv[1], encoding="utf-8") as fh:
    pd = json.load(fh)
assert pd.get("schemaVersion") == "program-directory/v1"
assert isinstance(pd.get("programs"), list) and len(pd["programs"]) > 0
PY

# 5. SPA deep links refresh to index.html (200 HTML, no-cache).
for route in /leaderboards/pr_opened /contributors /contributions/example /activity /methodology /methodology/pr_opened /coverage /corrections /account /admin /live /start; do
  rhdr="$(c -o "$TMPDIR_VERIFY/route.html" -D - --max-time 15 "$BASE$route")"
  rcode="$(printf '%s' "$rhdr" | head -1 | awk '{print $2}')"
  if [ "$rcode" = "200" ] && grep -q 'id="root"' "$TMPDIR_VERIFY/route.html" && grep -qi '^cache-control:.*no-cache' <<<"$rhdr"; then
    ok "deep link $route -> 200 SPA (no-cache)"
  else
    bad "deep link $route -> $rcode"
  fi
done

# 6. Missing assets and paths with file extensions return real 404 (not SPA HTML).
for missing in "/assets/does-not-exist-$SHA.js" "/does-not-exist-$SHA.json"; do
  mcode="$(c -o /dev/null -w '%{http_code}' --max-time 15 "$BASE$missing")"
  [ "$mcode" = "404" ] && ok "missing static path $missing -> 404" || bad "missing static path $missing -> $mcode (expected 404)"
done

# 7. Dotfiles blocked (403/404) and /.well-known preserved (never rewritten to SPA).
htcode="$(c -o /dev/null -w '%{http_code}' --max-time 15 "$BASE/.htaccess")"
if [ "$htcode" = "403" ] || [ "$htcode" = "404" ]; then
  ok "dotfile /.htaccess blocked ($htcode)"
else
  bad "dotfile /.htaccess returned $htcode (expected 403/404)"
fi

wk="$(c -o "$TMPDIR_VERIFY/wk" -w '%{http_code}' --max-time 15 "$BASE/.well-known/pyai-nonexistent")"
if [ "$wk" != "200" ] || ! grep -q 'id="root"' "$TMPDIR_VERIFY/wk"; then
  ok "/.well-known not rewritten to SPA ($wk)"
else
  bad "/.well-known served SPA HTML"
fi

# 8. Backend routes (/api/*, /controls/*, /webhooks/*) must never serve SPA HTML;
# directly against GoDaddy origin they must return 404.
for backend in /api/v1/health /controls/auth/login /webhooks/github; do
  bcode="$(c -o "$TMPDIR_VERIFY/backend" -w '%{http_code}' --max-time 15 "$BASE$backend")"
  if grep -q 'id="root"' "$TMPDIR_VERIFY/backend" 2>/dev/null; then
    bad "backend path $backend served SPA HTML ($bcode)"
  else
    ok "backend path $backend did not serve SPA HTML ($bcode)"
  fi
  if [ -n "$ORIGIN_IP" ]; then
    ocode="$(curl -sS -o "$TMPDIR_VERIFY/origin-backend" -w '%{http_code}' --proto '=https' --tlsv1.2 -A "$UA" --max-time 15 --resolve "$HOST:443:$ORIGIN_IP" "$BASE$backend")"
    if [ "$ocode" = "404" ] && ! grep -q 'id="root"' "$TMPDIR_VERIFY/origin-backend" 2>/dev/null; then
      ok "origin $backend -> 404"
    else
      bad "origin $backend -> $ocode (expected 404)"
    fi
  fi
done

# 9. Canonical redirects: HTTP -> HTTPS and www.leaderboard -> leaderboard.
http_resolve=()
if [ "${#extra_resolve[@]}" -gt 0 ] && [ -n "$ORIGIN_IP" ]; then
  http_resolve=(--resolve "$HOST:80:$ORIGIN_IP")
fi
loc="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -A "$UA" --max-time 15 "${http_resolve[@]}" "http://$HOST/leaderboards")"
[[ "$loc" == 30[18]\ https://$HOST/leaderboards ]] && ok "http -> https ($loc)" || bad "http redirect: $loc"

if [ -n "$ORIGIN_IP" ]; then
  www_loc="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -A "$UA" --max-time 15 --resolve "www.$HOST:80:$ORIGIN_IP" "http://www.$HOST/leaderboards?x=1")"
  [[ "$www_loc" == "301 https://$HOST/leaderboards?x=1" ]] && ok "www -> canonical on origin ($www_loc)" || bad "www redirect on origin: $www_loc"
elif [ "${VERIFY_WWW:-0}" = "1" ]; then
  www_loc="$(c -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 15 "https://www.$HOST/leaderboards?x=1")"
  [[ "$www_loc" == "301 https://$HOST/leaderboards?x=1" ]] && ok "www -> canonical ($www_loc)" || bad "www redirect: $www_loc"
fi

if [ "$fail" -ne 0 ]; then
  echo "Live verification FAILED"
  exit 1
fi
echo "Live verification passed for $SHA"
