#!/usr/bin/env bash
# The move to closure task C6b's layout, between `gen-secrets.sh --add-missing` and `docker compose up`: compares each
# file in secrets/ with the value the running container that uses it holds in its environment, the value compose really
# passed (shell variables and every .env form included), which gen-secrets.sh could only infer from .env's plain lines.
# A difference would recreate n8n on another key (it then refuses to start) or another password. Run it while the stack
# still runs on C6's layout: once moved, the containers hold only the *_FILE names, and every line reads DIFFERS.
# Prints "same" or "DIFFERS" and the file name only, never a value; exits 1 on any difference or unreadable container.
# It runs before the secrets split (README §1), so plain docker compose, which reads the root .env.
set -uo pipefail
cd "$(dirname "$0")/.."
status=0
nl=$'\n' # outside the expansion below: bash 3.2 reads $'...' inside double quotes literally
for check in n8n:N8N_ENCRYPTION_KEY:n8n-encryption-key n8n:DB_POSTGRESDB_PASSWORD:n8n-db-password \
  n8n:N8N_RUNNERS_AUTH_TOKEN:n8n-runners-auth-token n8n-postgres:POSTGRES_PASSWORD:postgres-superuser-password; do
  IFS=: read -r service var file <<<"$check"
  # printenv ends the value with one newline; only that one is dropped, so a value that itself ends in one still differs.
  # The trailing dot keeps $(...) from dropping the rest, and the subshell keeps printenv's status.
  if [ -s "secrets/$file" ] && running=$(docker compose exec -T "$service" printenv "$var" 2>/dev/null; s=$?; echo .; exit $s) &&
    running=${running%.} && printf '%s' "${running%"$nl"}" | cmp -s - "secrets/$file"; then
    echo "same: secrets/$file"
  else
    echo "DIFFERS: secrets/$file ($service's $var, or $service not running)"
    status=1
  fi
done
unset running
[ "$status" = 0 ] && echo "every secret file matches the running stack: docker compose up -d --wait" ||
  echo "do not run docker compose up: find out why before n8n is recreated (README)" >&2
exit "$status"
