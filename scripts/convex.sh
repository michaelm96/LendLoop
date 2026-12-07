#!/usr/bin/env bash
# The Convex CLI with the deployment admin key from secrets/convex-admin.env, never from .env.local, which Next.js loads
# (ASVS 15.2.5): `bash scripts/convex.sh run internal/admin:setRole '{...}'` stands for `npx convex run ...`. Every script
# and test that runs the CLI goes through here. The file's URL and key are exported to npx only, over any already in the
# environment, so npx convex never falls back to a key in .env.local. LENDLOOP_SECRETS_DIR=secrets-test is the test
# stack's (scripts/test-stack.sh writes its file). Refuses a missing file, one other users can read, any line but a
# comment or one plain CONVEX_SELF_HOSTED_URL= or CONVEX_SELF_HOSTED_ADMIN_KEY= line (no export, `NAME: value` or other
# name), and an empty key or URL. Never prints the key.
set -euo pipefail
cd "$(dirname "$0")/.."
secrets=${LENDLOOP_SECRETS_DIR:-secrets}
[[ $secrets =~ ^secrets[A-Za-z0-9._-]*$ ]] || { echo "LENDLOOP_SECRETS_DIR must name a secrets* directory in the repo root" >&2; exit 2; }
file=$secrets/convex-admin.env
refuse() { echo "convex: $*; npx convex was not run" >&2; exit 1; }
[ -f "$file" ] || refuse "no $file: write it as README §2 says (scripts/test-stack.sh up for the test stack)"
[ "$(ls -l "$file" | cut -c2-10)" = rw------- ] || refuse "$file must be mode 600: chmod 600 $file"
text=$(tr -d '\r' < "$file") # a CRLF file would put a carriage return at the end of the key
! grep -qvE '^(#.*)?$|^CONVEX_SELF_HOSTED_(URL|ADMIN_KEY)=' <<<"$text" || refuse "every line of $file must be a comment or one plain NAME=value line for CONVEX_SELF_HOSTED_URL or CONVEX_SELF_HOSTED_ADMIN_KEY"
val() { sed -n "s/^$1=//p" <<<"$text" | tail -n 1; }
url=$(val CONVEX_SELF_HOSTED_URL)
key=$(val CONVEX_SELF_HOSTED_ADMIN_KEY)
unset text
[[ $url =~ ^https?://[^[:space:]]+$ ]] || refuse "CONVEX_SELF_HOSTED_URL in $file is not a URL"
[[ $key =~ ^[^[:space:]]+$ ]] || refuse "CONVEX_SELF_HOSTED_ADMIN_KEY is empty in $file, or holds a space: docker compose exec convex-backend ./generate_admin_key.sh (README §2)"
export CONVEX_SELF_HOSTED_URL=$url CONVEX_SELF_HOSTED_ADMIN_KEY=$key
unset key
exec npx convex "$@"
