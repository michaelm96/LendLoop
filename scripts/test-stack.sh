#!/usr/bin/env bash
# The test stack (U1): compose project lendloop-test, on its own ports, volumes and secret files (docker-compose.test.yml).
# Every E2E and integration run goes here; tests/test-stack.ts refuses any other target.
#   up      Makes secrets-test/ (compose.env and the compose secret files) with gen-secrets.sh and gen-automation-keys.sh
#           pointed at it, so no dev key is reused; starts the stack; creates the n8n owner through n8n's REST setup (the
#           password stays in secrets-test/compose.env); writes secrets-test/convex-admin.env (the test Convex's URL and
#           admin key) and .env.test.local (the URLs and the compose target, no secret: every test process and the E2E
#           server load it), both at mode 600; sets the Convex env README §2 lists and deploys the functions, through
#           scripts/convex.sh; runs setup-automation.sh, keeping the HMAC keys (the integration helpers sign with them).
#           Each step runs only when its input changed (.env.test.stamp; a new volume counts), so a second up changes
#           nothing.
#   down    Stops the stack and keeps its volumes.
#   status  Its containers, and whether Convex, n8n and Mailpit answer on their URLs.
# The Clerk keys are read from .env.local, which the dev stack shares, and never copied. This script never reads or writes
# the dev stack's secrets/ or containers. Prints no secret.
set -euo pipefail
cd "$(dirname "$0")/.."
env=secrets-test/compose.env
export COMPOSE_PROJECT_NAME=lendloop-test COMPOSE_FILE=docker-compose.yml:docker-compose.test.yml COMPOSE_ENV_FILES=$env
export LENDLOOP_ENV_FILE=$env LENDLOOP_SECRETS_DIR=secrets-test LENDLOOP_KEEP_HMAC_KEYS=1
convex=http://127.0.0.1:13210 site=http://127.0.0.1:13211 n8n=http://127.0.0.1:15678 mailpit=http://127.0.0.1:18025
envlocal=.env.test.local admin=secrets-test/convex-admin.env stamps=.env.test.stamp
umask 077

val() { if [ -e "$2" ]; then sed -n "s/^$1=//p" "$2" | tail -n 1; fi; }
fail() { echo "test-stack: $*" >&2; exit 1; }
changed=false
stamp() { # stamp <name> <value>: records that step <name> ran for this input
  local rest
  rest=$(grep -v "^$1=" "$stamps" 2>/dev/null || true)
  { [ -z "$rest" ] || printf '%s\n' "$rest"; printf '%s=%s\n' "$1" "$2"; } > "$stamps"
}
hash_of() { shasum | cut -c1-40; } # a fingerprint of a step's inputs; never of a secret's text alone
volume_born() { docker volume inspect -f '{{.CreatedAt}}' "lendloop-test_$1" 2>/dev/null || echo none; }

up() {
  # The Clerk issuer for Convex's auth config: the Frontend API host the publishable key encodes. Public; not printed.
  local pk host
  pk=$(val NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY .env.local)
  [ -n "$pk" ] || fail ".env.local has no NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: add the Clerk keys (README §2)"
  host=$(printf '%s' "${pk#pk_*_}" | base64 -d 2>/dev/null | tr -d '$' || true)
  unset pk
  [[ $host =~ ^[a-z0-9.-]+$ ]] || fail "could not read the Clerk issuer host from NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY"
  [ -n "$(val CLERK_SECRET_KEY .env.local)" ] || fail ".env.local has no CLERK_SECRET_KEY: add the Clerk keys (README §2)"

  # 1. Secrets of its own: secrets-test/, never the dev secrets/.
  if [ ! -e "$env" ]; then
    bash scripts/gen-secrets.sh
    bash scripts/gen-automation-keys.sh
    changed=true
  elif ! [ -s secrets-test/n8n-encryption-key ] || ! [ -s secrets-test/n8n-db-password ] || ! [ -s secrets-test/postgres-superuser-password ] || ! [ -s secrets-test/n8n-runners-auth-token ] || ! grep -qE '^ADMIN_ASSERTION_KEY=[0-9a-f]{64}$' "$env"; then
    bash scripts/gen-secrets.sh --add-missing # remakes a missing file from compose.env, byte for byte; adds a missing ADMIN_ASSERTION_KEY
    changed=true
  fi

  # 2. The stack. Containers whose configuration is unchanged are left running as they are.
  local up_out
  up_out=$(docker compose up -d --wait 2>&1) || { printf '%s\n' "$up_out" >&2; fail "docker compose up --wait failed (a service is unhealthy or did not start): docker compose ps (with the variables at the top of this script)"; }
  printf '%s\n' "$up_out" | grep -vE ' (Running|Healthy|Waiting) *$' || true # compose ends each status with a space
  [ "$(docker compose ps --status running --services | grep -c .)" -ge 8 ] || fail "not every service is running: docker compose ps (with the variables at the top of this script)"

  # 3. The n8n owner, once. Until it exists, n8n's first visitor would become its admin.
  local settings pw code
  settings=$(curl -sf -m 10 "$n8n/rest/settings" || true)
  if [[ $settings == *'"showSetupOnFirstLoad":true'* ]]; then
    if ! grep -q '^TEST_N8N_OWNER_PASSWORD=.' "$env"; then
      # Generated first: a failure inside printf's arguments would not stop the script and would write a bare "Aa1".
      command -v openssl >/dev/null || fail "openssl required"
      pw=$(openssl rand -hex 16)
      [[ $pw =~ ^[0-9a-f]{32}$ ]] || fail "openssl rand returned no password"
      printf 'TEST_N8N_OWNER_PASSWORD=Aa1%s\n' "$pw" >> "$env" # Aa1: n8n wants an uppercase letter and a digit
    fi
    pw=$(val TEST_N8N_OWNER_PASSWORD "$env")
    [ -n "$pw" ] || fail "no TEST_N8N_OWNER_PASSWORD in $env"
    # The body on stdin: no temp file to clean up, and the password never reaches argv.
    code=$(printf '{"email":"owner@lendloop.test","firstName":"Test","lastName":"Owner","password":"%s"}' "$pw" |
      curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data-binary @- "$n8n/rest/owner/setup" || true)
    unset pw
    [ "$code" = 200 ] || fail "n8n's owner setup answered HTTP $code"
    echo "test-stack: n8n owner created (owner@lendloop.test; its password is in $env)"
    changed=true
  elif [[ $settings != *'"showSetupOnFirstLoad":false'* ]]; then
    fail "n8n does not answer at $n8n/rest/settings"
  fi

  # 4. The test Convex's admin file, for scripts/convex.sh (the steps below and the tests), and .env.test.local: how the
  # tests (tests/test-stack.ts) reach this stack. A changed file is rewritten whole.
  local key want
  key=$(val CONVEX_SELF_HOSTED_ADMIN_KEY "$admin")
  [ -n "$key" ] || key=$(docker compose exec -T convex-backend ./generate_admin_key.sh | tail -n 1)
  [[ $key =~ ^[^[:space:]]+$ ]] || fail "no admin key from the test Convex"
  want=$(printf '%s\n' "CONVEX_SELF_HOSTED_URL=$convex" "CONVEX_SELF_HOSTED_ADMIN_KEY=$key")
  unset key
  if [ ! -e "$admin" ] || [ "$(cat "$admin")" != "$want" ]; then
    printf '%s\n' "$want" > "$admin"
    chmod 600 "$admin"
    echo "test-stack: wrote $admin"
    changed=true
  fi
  want=$(printf '%s\n' \
    "# Written by scripts/test-stack.sh up: the test stack (compose project lendloop-test). Loaded by playwright.config.ts" \
    "# and vitest.integration.config.ts into every test process and the E2E server, so no secret: the admin key is in" \
    "# $admin, which scripts/convex.sh reads. Never point these at the dev stack." \
    "CONVEX_SELF_HOSTED_URL=$convex" \
    "NEXT_PUBLIC_CONVEX_URL=$convex" \
    "CONVEX_SERVER_URL=$convex" \
    "LENDLOOP_CONVEX_SITE_URL=$site" \
    "LENDLOOP_N8N_URL=$n8n" \
    "LENDLOOP_MAILPIT_URL=$mailpit" \
    "COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME" \
    "COMPOSE_FILE=$COMPOSE_FILE" \
    "COMPOSE_ENV_FILES=$COMPOSE_ENV_FILES" \
    "LENDLOOP_ENV_FILE=$LENDLOOP_ENV_FILE" \
    "LENDLOOP_SECRETS_DIR=$LENDLOOP_SECRETS_DIR")
  if [ ! -e "$envlocal" ] || [ "$(cat "$envlocal")" != "$want" ]; then
    printf '%s\n' "$want" > "$envlocal"
    chmod 600 "$envlocal"
    echo "test-stack: wrote $envlocal"
    changed=true
  fi
  unset want

  # 5. Convex: the auth issuer, then the functions, whenever convex/, the lockfile, the issuer or the volume changed.
  local s
  s=$({ printf '%s\n' "$host" "$(volume_born convex-data)"; find convex package-lock.json -type f ! -path 'convex/_generated/*' -print0 | sort -z | xargs -0 shasum; } | hash_of)
  if [ "$(val convex "$stamps")" != "$s" ]; then
    printf 'https://%s' "$host" | bash scripts/convex.sh env set CLERK_JWT_ISSUER_DOMAIN
    bash scripts/convex.sh deploy -y
    stamp convex "$s"
    changed=true
  fi

  # 6. n8n's credentials and workflows, and the Convex env for them and ADMIN_ASSERTION_KEY (setup-automation.sh), whenever
  # the workflows, the script, the keys or n8n's volume changed. The keys enter only as part of one fingerprint, never alone.
  s=$({ find n8n/workflows scripts/setup-automation.sh -type f -print0 | sort -z | xargs -0 shasum; grep -E '^(LENDLOOP_|ADMIN_ASSERTION_KEY=)' "$env"; volume_born n8n-db; } | hash_of)
  if [ "$(val automation "$stamps")" != "$s" ]; then
    LENDLOOP_N8N_URL=$n8n bash scripts/setup-automation.sh
    stamp automation "$s"
    changed=true
  fi

  if $changed; then echo "test-stack: up"; else echo "test-stack: up to date, nothing changed"; fi
  echo "test-stack: Convex $convex, n8n $n8n, Mailpit $mailpit (compose project $COMPOSE_PROJECT_NAME)"
}

case "${1:-}" in
  up) up ;;
  down)
    [ -e "$env" ] || fail "no $env: nothing to stop"
    docker compose stop
    echo "test-stack: stopped; its volumes are kept (scripts/test-stack.sh up starts it again)" ;;
  status)
    [ -e "$env" ] || fail "no $env: run scripts/test-stack.sh up"
    docker compose ps --format '{{.Service}}: {{.Status}}'
    for u in "$convex/version" "$n8n/healthz" "$mailpit/readyz"; do
      echo "test-stack: $u answers HTTP $(curl -s -o /dev/null -m 5 -w '%{http_code}' "$u" || true)" # 000: no answer
    done
    echo "test-stack: Convex $convex, n8n $n8n, Mailpit $mailpit; $envlocal $([ -e "$envlocal" ] && echo present || echo missing)" ;;
  *) echo "usage: bash scripts/test-stack.sh up|down|status" >&2; exit 2 ;;
esac
