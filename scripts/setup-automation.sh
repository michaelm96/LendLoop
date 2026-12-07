#!/usr/bin/env bash
# Connects Convex and n8n. Idempotent: run it again after any change to n8n/workflows.
#   0. The HMAC keys: the pair in secrets/compose.env (scripts/gen-automation-keys.sh), or, when the host holds none, a
#      fresh pair it generates there, so every re-run on the dev stack installs new keys on both sides.
#   1. Convex env: the webhook base URL, the four LENDLOOP_* values and ADMIN_ASSERTION_KEY (from the Next server's env
#      file), each piped on stdin (never in argv), through scripts/convex.sh (the admin key from secrets/convex-admin.env).
#   2. n8n credentials: both HMAC keys and the Mailpit SMTP, from a private temp file removed on exit.
#   3. The three workflows: imported (the same ID overwrites) and published, the error reporter first.
#   4. Once the webhook answers, removes the keys from secrets/compose.env: Convex and n8n are their only holders (ASVS
#      11.1.1). A failed run leaves them there, and the next run installs the same pair. LENDLOOP_KEEP_HMAC_KEYS=1 (the
#      test stack, scripts/test-stack.sh) keeps them: the integration helpers sign requests with them.
# Needs the stack up and an n8n owner account (refuses without one, before changing anything). LENDLOOP_ENV_FILE and
# LENDLOOP_SECRETS_DIR point it at another stack's files. Never prints a key.
set -euo pipefail
cd "$(dirname "$0")/.."
n8n=${LENDLOOP_N8N_URL:-http://127.0.0.1:5678} # n8n's published port; another only for a second compose project
env=${LENDLOOP_ENV_FILE:-secrets/compose.env}
[[ $env =~ ^secrets[A-Za-z0-9._-]*/compose\.env$ ]] || { echo "LENDLOOP_ENV_FILE must name a compose.env in a secrets* directory in the repo root" >&2; exit 2; }
[ -f "$env" ] || { echo "$env missing: run scripts/gen-secrets.sh (scripts/test-stack.sh up for the test stack)" >&2; exit 1; }
export COMPOSE_ENV_FILES=$env # compose's values and the keys from the same stack's file

# grep reads all of ps's output (no -q): under pipefail, an early exit would SIGPIPE ps and fail the pipeline.
docker compose ps --status running --services | grep -x n8n >/dev/null || { echo "n8n is not running: scripts/compose up -d --wait" >&2; exit 1; }
# Before anything is set or imported: an n8n with no owner account makes its first visitor the instance admin, who
# could sign as lendloop-n2c and mail through lendloop-smtp (ASVS 8.4.2). Fails closed: anything but an explicit
# `false` (including n8n not answering) stops here. The owner creates the account; this script never does.
settings=$(curl -sf -m 10 "$n8n/rest/settings" || true) # read whole: `| grep -q` can SIGPIPE curl
[[ $settings == *'"showSetupOnFirstLoad":false'* ]] || {
  echo "n8n has no owner account yet (or did not answer): open $n8n, create the owner with a password from your password manager, then run this again" >&2
  exit 1
}

# 0. The keys. Past the owner check, so a refusal writes nothing.
grep -qE '^LENDLOOP_(C2N|N2C)_' "$env" || bash scripts/gen-automation-keys.sh
val() { sed -n "s/^$1=//p" "$env" | tail -n 1; }
c2n_key=$(val LENDLOOP_C2N_KEY)
n2c_key=$(val LENDLOOP_N2C_KEY)
c2n_id=$(val LENDLOOP_C2N_KEY_ID)
n2c_id=$(val LENDLOOP_N2C_KEY_ID)
hex64='^[0-9a-f]{64}$'
[[ $c2n_key =~ $hex64 && $n2c_key =~ $hex64 ]] || { echo "LENDLOOP_C2N_KEY and LENDLOOP_N2C_KEY in $env must be 64 lowercase hex: delete every LENDLOOP_C2N_* and LENDLOOP_N2C_* line there and run this again, which makes a new pair" >&2; exit 1; }
[ "$c2n_key" != "$n2c_key" ] || { echo "LENDLOOP_C2N_KEY and LENDLOOP_N2C_KEY must differ" >&2; exit 1; }
# The workflows pin these IDs (n8n can't read env), so any other value would fail every signature check.
[ "$c2n_id" = c2n-1 ] && [ "$n2c_id" = n2c-1 ] || { echo "LENDLOOP_C2N_KEY_ID must be c2n-1 and LENDLOOP_N2C_KEY_ID n2c-1" >&2; exit 1; }
# The admin assertion key (7.4.2) from the Next server's env file, where scripts/gen-secrets.sh made it: .env.local on
# the dev stack, the stack's own compose.env on the test stack. It stays there: the Next server signs with it.
server_env=$env
[ "$env" != secrets/compose.env ] || server_env=.env.local
admin_key=$(if [ -e "$server_env" ]; then sed -n 's/^ADMIN_ASSERTION_KEY=//p' "$server_env" | tail -n 1; fi)
[[ $admin_key =~ $hex64 ]] || { echo "$server_env has no ADMIN_ASSERTION_KEY of 64 lowercase hex: run bash scripts/gen-secrets.sh --add-missing first" >&2; exit 1; }

# 1. Convex env. printf is a shell builtin, so the value never reaches a process's argv (convex prints only the name).
set_convex() { printf '%s' "$2" | bash scripts/convex.sh env set "$1"; }
set_convex N8N_WEBHOOK_BASE_URL http://n8n:5678/webhook
set_convex LENDLOOP_C2N_KEY "$c2n_key"
set_convex LENDLOOP_N2C_KEY "$n2c_key"
set_convex LENDLOOP_C2N_KEY_ID "$c2n_id"
set_convex LENDLOOP_N2C_KEY_ID "$n2c_id"
set_convex ADMIN_ASSERTION_KEY "$admin_key"
unset admin_key

# 2 and 3 copy files into the n8n container. Copies arrive root-owned, so root removes them, on exit too.
in_creds=/tmp/lendloop-credentials.json
in_workflows=/tmp/lendloop-workflows
umask 077
creds=$(mktemp)
cleanup() {
  rm -f "$creds"
  docker compose exec -T -u root n8n rm -rf "$in_creds" "$in_workflows" >/dev/null 2>&1 || true
}
trap cleanup EXIT

cat > "$creds" <<EOT
[
  {"id": "lendloopCredC2N1", "name": "lendloop-c2n", "type": "crypto", "data": {"hmacSecret": "${c2n_key}"}},
  {"id": "lendloopCredN2C1", "name": "lendloop-n2c", "type": "crypto", "data": {"hmacSecret": "${n2c_key}"}},
  {"id": "lendloopCredSmtp", "name": "lendloop-smtp", "type": "smtp", "data": {"user": "", "password": "", "host": "mailpit", "port": 1025, "secure": false}}
]
EOT
docker compose cp "$creds" "n8n:$in_creds"
docker compose exec -T -u root n8n chown node:node "$in_creds" # mode 600 from mktemp: only n8n's user may read it
docker compose exec -T n8n n8n import:credentials --input="$in_creds"
docker compose exec -T -u root n8n rm -f "$in_creds"

docker compose exec -T -u root n8n rm -rf "$in_workflows"
docker compose cp n8n/workflows "n8n:$in_workflows"
docker compose exec -T n8n n8n import:workflow --separate --input="$in_workflows"
# The error reporter first, so the other two can report from their first run (it must be published on 3.4.4).
for id in lendloopErrorWf1 lendloopNotify01 lendloopOverdue1; do
  docker compose exec -T n8n n8n publish:workflow --id="$id"
done
docker compose exec -T -u root n8n rm -rf "$in_workflows"

# A running n8n applies a publish within seconds: wait until the webhook refuses an unsigned POST with 401.
for _ in $(seq 1 30); do
  if [ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "$n8n/webhook/lendloop-notify")" = 401 ]; then
    echo "automation set up: Convex env, 3 n8n credentials, 3 workflows published; the notify webhook answers 401 unsigned"
    if [ "${LENDLOOP_KEEP_HMAC_KEYS:-}" != 1 ]; then # 4. Through a temp file beside it, so a failure leaves it whole.
      kept=$(mktemp "$env.XXXXXX")
      grep -vE '^LENDLOOP_(C2N|N2C)_' "$env" > "$kept" || [ $? = 1 ]
      mv "$kept" "$env" # mode 600 from mktemp
      echo "removed the HMAC keys from $env: Convex and n8n hold them; a re-run makes a new pair"
    fi
    exit 0
  fi
  sleep 2
done
echo "the notify webhook did not answer an unsigned POST with 401 within 60 s" >&2
exit 1
