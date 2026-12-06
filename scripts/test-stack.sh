#!/usr/bin/env bash
# The test stack (U1): compose project lendloop-test, on its own ports, volumes and secret files (docker-compose.test.yml).
# Every E2E and integration run goes here; tests/test-stack.ts refuses any other target.
#   up      Makes .env.test and secrets-test/ with gen-secrets.sh and gen-automation-keys.sh pointed at them, so no dev key
#           is reused; starts the stack; creates the n8n owner through n8n's REST setup (the password stays in .env.test);
#           writes .env.test.local (the URLs, the test Convex's admin key, the compose target) at mode 600; sets the Convex
#           env README §2 lists and deploys the functions; runs setup-automation.sh. Each step runs only when its input
#           changed (.env.test.stamp; a new volume counts), so a second up changes nothing.
#   down    Stops the stack and keeps its volumes.
#   status  Its containers, and whether Convex, n8n and Mailpit answer on their URLs.
# The Clerk keys are read from .env.local, which the dev stack shares, and never copied. This script never reads or writes
# the dev stack's .env, secrets/ or containers. Prints no secret.
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME=lendloop-test COMPOSE_FILE=docker-compose.yml:docker-compose.test.yml COMPOSE_ENV_FILES=.env.test
export LENDLOOP_ENV_FILE=.env.test LENDLOOP_SECRETS_DIR=secrets-test
convex=http://127.0.0.1:13210 site=http://127.0.0.1:13211 n8n=http://127.0.0.1:15678 mailpit=http://127.0.0.1:18025
envlocal=.env.test.local stamps=.env.test.stamp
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

  # 1. Secrets of its own: .env.test and secrets-test/, never the dev .env or secrets/.
  if [ ! -e .env.test ]; then
    bash scripts/gen-secrets.sh
    bash scripts/gen-automation-keys.sh
    changed=true
  elif ! [ -s secrets-test/n8n-encryption-key ] || ! [ -s secrets-test/n8n-db-password ] || ! [ -s secrets-test/postgres-superuser-password ] || ! [ -s secrets-test/n8n-runners-auth-token ]; then
    bash scripts/gen-secrets.sh --add-missing # remakes a missing file from .env.test, byte for byte
    changed=true
  fi

  # 2. The stack. Containers whose configuration is unchanged are left running as they are.
  local up_out
  up_out=$(docker compose up -d --wait 2>&1) || { printf '%s\n' "$up_out" >&2; fail "docker compose up --wait failed (a service is unhealthy or did not start): docker compose ps (with the variables at the top of this script)"; }
  printf '%s\n' "$up_out" | grep -vE ' (Running|Healthy|Waiting) *$' || true # compose ends each status with a space
  [ "$(docker compose ps --status running --services | grep -c .)" -ge 8 ] || fail "not every service is running: docker compose ps (with the variables at the top of this script)"

  # 3. The n8n owner, once. Until it exists, n8n's first visitor would become its admin.
  local settings pw body code
  settings=$(curl -sf -m 10 "$n8n/rest/settings" || true)
  if [[ $settings == *'"showSetupOnFirstLoad":true'* ]]; then
    grep -q '^TEST_N8N_OWNER_PASSWORD=.' .env.test || printf 'TEST_N8N_OWNER_PASSWORD=Aa1%s\n' "$(openssl rand -hex 16)" >> .env.test
    pw=$(val TEST_N8N_OWNER_PASSWORD .env.test)
    [ -n "$pw" ] || fail "no TEST_N8N_OWNER_PASSWORD in .env.test"
    body=$(mktemp)
    printf '{"email":"owner@lendloop.test","firstName":"Test","lastName":"Owner","password":"%s"}' "$pw" > "$body"
    unset pw
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' --data-binary "@$body" "$n8n/rest/owner/setup" || true)
    rm -f "$body"
    [ "$code" = 200 ] || fail "n8n's owner setup answered HTTP $code"
    echo "test-stack: n8n owner created (owner@lendloop.test; its password is in .env.test)"
    changed=true
  elif [[ $settings != *'"showSetupOnFirstLoad":false'* ]]; then
    fail "n8n does not answer at $n8n/rest/settings"
  fi

  # 4. .env.test.local: how the tests (tests/test-stack.ts) and the steps below reach this stack.
  local key want
  key=$(val CONVEX_SELF_HOSTED_ADMIN_KEY "$envlocal")
  [ -n "$key" ] || key=$(docker compose exec -T convex-backend ./generate_admin_key.sh | tail -n 1)
  [[ $key =~ ^[^[:space:]]+$ ]] || fail "no admin key from the test Convex"
  # C7b: when CONVEX_SERVER_URL lands, add CONVEX_SERVER_URL=$convex here and to tests/test-stack.ts.
  want=$(printf '%s\n' \
    "# Written by scripts/test-stack.sh up: the test stack (compose project lendloop-test). Loaded over .env.local by" \
    "# playwright.config.ts and vitest.integration.config.ts. Never point these at the dev stack." \
    "CONVEX_SELF_HOSTED_URL=$convex" \
    "CONVEX_SELF_HOSTED_ADMIN_KEY=$key" \
    "NEXT_PUBLIC_CONVEX_URL=$convex" \
    "LENDLOOP_CONVEX_SITE_URL=$site" \
    "LENDLOOP_N8N_URL=$n8n" \
    "LENDLOOP_MAILPIT_URL=$mailpit" \
    "COMPOSE_PROJECT_NAME=$COMPOSE_PROJECT_NAME" \
    "COMPOSE_FILE=$COMPOSE_FILE" \
    "COMPOSE_ENV_FILES=$COMPOSE_ENV_FILES" \
    "LENDLOOP_ENV_FILE=$LENDLOOP_ENV_FILE")
  if [ ! -e "$envlocal" ] || [ "$(cat "$envlocal")" != "$want" ]; then
    printf '%s\n' "$want" > "$envlocal"
    chmod 600 "$envlocal"
    echo "test-stack: wrote $envlocal"
    changed=true
  fi
  unset want
  export CONVEX_SELF_HOSTED_URL=$convex CONVEX_SELF_HOSTED_ADMIN_KEY=$key # npx convex reads these before .env.local
  unset key

  # 5. Convex: the auth issuer, then the functions, whenever convex/, the lockfile, the issuer or the volume changed.
  local s
  s=$({ printf '%s\n' "$host" "$(volume_born convex-data)"; find convex package-lock.json -type f ! -path 'convex/_generated/*' -print0 | sort -z | xargs -0 shasum; } | hash_of)
  if [ "$(val convex "$stamps")" != "$s" ]; then
    printf 'https://%s' "$host" | npx convex env set CLERK_JWT_ISSUER_DOMAIN
    npx convex deploy -y
    stamp convex "$s"
    changed=true
  fi

  # 6. n8n's credentials and workflows, and the Convex env for them (setup-automation.sh), whenever the workflows, the
  # script, the keys or n8n's volume changed. The keys enter only as part of one fingerprint, never alone.
  s=$({ find n8n/workflows scripts/setup-automation.sh -type f -print0 | sort -z | xargs -0 shasum; grep '^LENDLOOP_' .env.test; volume_born n8n-db; } | hash_of)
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
    [ -e .env.test ] || fail "no .env.test: nothing to stop"
    docker compose stop
    echo "test-stack: stopped; its volumes are kept (scripts/test-stack.sh up starts it again)" ;;
  status)
    [ -e .env.test ] || fail "no .env.test: run scripts/test-stack.sh up"
    docker compose ps --format '{{.Service}}: {{.Status}}'
    for u in "$convex/version" "$n8n/healthz" "$mailpit/readyz"; do
      echo "test-stack: $u answers HTTP $(curl -s -o /dev/null -m 5 -w '%{http_code}' "$u" || true)" # 000: no answer
    done
    echo "test-stack: Convex $convex, n8n $n8n, Mailpit $mailpit; $envlocal $([ -e "$envlocal" ] && echo present || echo missing)" ;;
  *) echo "usage: bash scripts/test-stack.sh up|down|status" >&2; exit 2 ;;
esac
