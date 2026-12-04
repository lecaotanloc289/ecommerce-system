#!/usr/bin/env bash
# Renders /srv/apps/elma/.env from Doppler (project `elma-ecommerce`, config `prd`) — Doppler is the
# source of truth for the VPS runtime env; never edit .env by hand (the next deploy overwrites it).
# Auth: the read-only service token in .doppler-token (mode 600, created once with
# `doppler configs tokens create … --config prd`). Run by .github/workflows/deploy-vps.yml before
# compose; by hand after changing Doppler: `/srv/apps/elma/sync-env.sh && docker compose up -d`.
#
# Values are written single-quoted, which compose (interpolation + env_file) takes literally, so a
# `$` or `#` inside a secret survives. A value holding a newline or a single quote cannot be
# expressed that way: the sync then FAILS (key name only, never the value) and the old .env stays —
# unless the key is in SKIP_KEYS (Doppler keys this stack does not read).
set -euo pipefail
cd "$(dirname "$0")"

# Multi-line Neon CA certificate of an earlier setup; the VPS talks to its own Postgres.
SKIP_KEYS="PG_CA_CERT"

if [ ! -s .doppler-token ]; then
  echo "sync-env: .doppler-token missing — keeping the current .env" >&2
  exit 1
fi

tmp=$(mktemp .env.XXXXXX)
trap 'rm -f "$tmp"' EXIT
chmod 600 "$tmp"

# The token goes in a header read from a file descriptor, not in curl's argv (visible in `ps`).
curl -fsS --retry 3 --max-time 30 \
  -H @<(printf 'Authorization: Bearer %s\n' "$(tr -d '[:space:]' <.doppler-token)") \
  'https://api.doppler.com/v3/configs/config/secrets/download?format=json' |
  SKIP_KEYS="$SKIP_KEYS" python3 -c '
import json, os, sys
skip = set(os.environ["SKIP_KEYS"].split())
secrets = json.load(sys.stdin)
bad = []
for key in sorted(secrets):
    value = secrets[key]
    if key.startswith("DOPPLER_") or key in skip:
        continue
    if not isinstance(value, str) or "\n" in value or "\x27" in value:
        bad.append(key)
        continue
    print(f"{key}=\x27{value}\x27")
if bad:
    sys.exit("sync-env: cannot write " + ", ".join(bad) + " (not a string, newline or single quote)")
' >"$tmp"

# Refuse to replace a working .env with one that cannot even start the database.
if ! grep -q "^POSTGRES_PASSWORD='[^']" "$tmp"; then
  echo "sync-env: POSTGRES_PASSWORD missing from Doppler — keeping the current .env" >&2
  exit 1
fi

if [ -f .env ]; then install -m 600 .env .env.prev; fi
mv "$tmp" .env
trap - EXIT
echo "sync-env: .env written ($(wc -l <.env) keys)"
