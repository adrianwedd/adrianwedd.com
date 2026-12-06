#!/usr/bin/env bash
# Upload the One Good Thermometer media and evidence bundle to R2 (cdn.adrianwedd.com/one-good-thermometer/),
# then verify each object on the CDN: status, type, byte ranges, and SHA-256 against the local file.
# Same mechanism and token as scripts/upload-media-to-r2.sh (CF_R2_API_TOKEN from the environment or .env).
#
#   ./scripts/one-good-thermometer/upload.sh [--dry-run] [--verify-only]
#
# Files come from public/ogt-media-local/ (written by prepare.py and bundle.py). Existing keys are never
# overwritten with different content: a changed file must get a new name (the bundle is versioned for this).
set -euo pipefail
cd "$(dirname "$0")/../.."

BUCKET="adrianwedd-com-media"
ACCOUNT_ID="eb44f406e11df8adec20cc1e7b66f151"
PREFIX="one-good-thermometer"
CDN="https://cdn.adrianwedd.com/${PREFIX}"
SRC="public/ogt-media-local"
DRY=false; VERIFY_ONLY=false
for a in "$@"; do case $a in --dry-run) DRY=true ;; --verify-only) VERIFY_ONLY=true ;; esac; done

BUNDLE=$(python3 -c "import json;print(json.load(open('src/data/one-good-thermometer/bundle.json'))['file'])")
FILES=(one-good-thermometer.mp4 mix-bottle-years-before.m4a mix-bottle-years-after.m4a ending-first.mp4 ending-final.mp4 "$BUNDLE")

mime() { case "${1##*.}" in mp4) echo video/mp4 ;; m4a) echo audio/mp4 ;; zip) echo application/zip ;; *) echo application/octet-stream ;; esac; }
sha() { shasum -a 256 "$1" | cut -d' ' -f1; }

if [ "$VERIFY_ONLY" = false ]; then
  if [ -z "${CF_R2_API_TOKEN:-}" ] && [ -f .env ]; then
    CF_R2_API_TOKEN=$(awk -F= '/^[[:space:]]*CF_R2_API_TOKEN=/{sub(/^[^=]*=/,""); gsub(/^["'\'']|["'\'']$/,""); print; exit}' .env)
  fi
  [ -n "${CF_R2_API_TOKEN:-}" ] || { echo "CF_R2_API_TOKEN not set"; exit 1; }
  HDR=$(mktemp); chmod 600 "$HDR"; trap 'rm -f "$HDR"' EXIT
  printf 'Authorization: Bearer %s\n' "$CF_R2_API_TOKEN" > "$HDR"
  for f in "${FILES[@]}"; do
    local_sha=$(sha "$SRC/$f")
    # already there? compare content, never overwrite a different object
    # check with a cache-busting query: a plain GET of a missing object makes the edge cache a 404 for 30 minutes
    probe="$CDN/$f?probe=$(date +%s)$RANDOM"
    remote_sha=$(curl -sf "$probe" | shasum -a 256 | cut -d' ' -f1 || true)
    if [ "$remote_sha" = "$local_sha" ]; then echo "  = $f (already published, identical)"; continue; fi
    if curl -sfI "$probe" >/dev/null; then echo "  ! $f exists on the CDN with different content; not overwriting"; exit 1; fi
    if [ "$DRY" = true ]; then echo "  [dry] $f ($(du -h "$SRC/$f" | cut -f1))"; continue; fi
    code=$(curl -s -o /dev/null -w "%{http_code}" -X PUT \
      "https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/r2/buckets/${BUCKET}/objects/${PREFIX}/${f}" \
      -H "@${HDR}" -H "Content-Type: $(mime "$f")" --data-binary "@$SRC/$f" --max-time 900)
    if [ "$code" = 200 ]; then echo "  ✓ $f"; continue; fi
    # the API token can lapse; fall back to wrangler's own login for the same account (objects up to 300 MB)
    if command -v wrangler >/dev/null && wrangler r2 object put "${BUCKET}/${PREFIX}/${f}" --file "$SRC/$f" \
        --content-type "$(mime "$f")" --remote >/dev/null 2>&1; then echo "  ✓ $f (via wrangler; API returned $code)"
    else echo "  ✗ $f (HTTP $code, and wrangler failed)"; exit 1; fi
  done
fi

[ "$DRY" = true ] && exit 0
echo "verifying on the CDN"
ok=true
for f in "${FILES[@]}"; do
  # the canonical URL as readers get it; if a stale 404 is cached at the edge this fails, as it should
  h=$(curl -sI --retry 2 "$CDN/$f")
  status=$(printf '%s' "$h" | head -1 | awk '{print $2}')
  ctype=$(printf '%s' "$h" | awk -F': ' 'tolower($1)=="content-type"{print $2}' | tr -d '\r')
  ranges=$(curl -s -o /dev/null -w "%{http_code}" -H "Range: bytes=0-1023" "$CDN/$f" || true)
  remote=$(curl -sf --retry 2 "$CDN/$f" | shasum -a 256 | cut -d' ' -f1 || true)
  local_sha=$(sha "$SRC/$f")
  if [ "$status" = 200 ] && [ "$ranges" = 206 ] && [ "$remote" = "$local_sha" ]; then
    echo "  ok $f  ($ctype, ranges ok, sha256 matches)"
  else
    echo "  FAIL $f  status=$status type=$ctype range=$ranges sha_match=$([ "$remote" = "$local_sha" ] && echo yes || echo no)"; ok=false
  fi
done
$ok
