#!/usr/bin/env bash
# Smoke test for the local infra stack. Run after `docker compose up -d --wait`. It reads each host port from compose,
# so it checks a second compose project on other ports too (COMPOSE_PROJECT_NAME and COMPOSE_FILE). Never prints a secret.
set -euo pipefail
cd "$(dirname "$0")/.."

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; exit 1; }
check() { # check <name> <cmd...>
  local name=$1; shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}
url() { echo "http://$(docker compose port "$1" "$2")"; } # url <service> <container port>
status() { curl -s -o /dev/null -w '%{http_code}' "$@" || true; }

convex=$(url convex-backend 3210)
n8n=$(url n8n 5678)
mailpit=$(url mailpit-proxy 8025)

check convex-backend-version curl -fsS "$convex/version"

code=$(status "$(url convex-backend 3211)/")
[ "$code" != "000" ] && pass convex-http-actions-reachable || fail convex-http-actions-reachable

check convex-dashboard curl -fsS "$(url convex-dashboard 6791)"
check n8n-healthz curl -fsS "$n8n/healthz"

# 13.4.5, 15.2.3: n8n's Swagger UI is off, and its public API takes no request without the editor's session. (n8n 3.4.1
# still serves /api/v1/openapi.yml, whatever its settings.)
[ "$(status "$n8n/api/v1/docs/")" = 404 ] && pass n8n-swagger-ui-off || fail n8n-swagger-ui-off
[ "$(status "$n8n/api/v1/workflows")" = 401 ] && pass n8n-public-api-needs-session || fail n8n-public-api-needs-session

# Mailpit, through its proxy. The login is the one in .env, handed to curl on stdin so it never reaches a process's argv.
mailpit_password=$(sed -n 's/^MAILPIT_UI_PASSWORD=//p' .env | tail -n 1)
signed_in() { printf 'user = "lendloop:%s"\n' "$mailpit_password" | curl -K - "$@"; }
check mailpit-api signed_in -fsS "$mailpit/api/v1/info"
[ "$(status "$mailpit/api/v1/messages")" = 401 ] && pass mailpit-needs-login || fail mailpit-needs-login
[ "$(signed_in -s -o /dev/null -w '%header{cache-control}' "$mailpit/api/v1/messages")" = no-store ] && pass mailpit-no-store || fail mailpit-no-store

# 13.2.2, 11.4.2: n8n's role is not a superuser and its verifier takes 100,000 iterations (the most n8n's client accepts),
# the superuser's 600,000. Prints only a SCRAM verifier's algorithm and iteration count, never a salt, key or other hash.
roles=$(docker compose exec -T n8n-postgres psql -U postgres -tAc \
  "select string_agg(rolname || ' ' || rolsuper || ' ' || case when rolpassword like 'SCRAM-SHA-256\$%' then split_part(rolpassword, ':', 1) else 'not SCRAM' end, ', ' order by rolname) from pg_authid where rolpassword is not null" || true)
[ "$roles" = 'n8n false SCRAM-SHA-256$100000, postgres true SCRAM-SHA-256$600000' ] && pass postgres-roles || { echo "$roles"; fail postgres-roles; }

cfg=$(docker compose config) || fail compose-config
! grep -q ':latest' <<<"$cfg" || fail no-latest-tags
pass no-latest-tags
bad=$(grep -E '^\s+image:' <<<"$cfg" | grep -v '@sha256:' || true)
[ -z "$bad" ] && pass images-pinned-by-digest || fail images-pinned-by-digest

unbound=$(docker compose config --format json | python3 -c '
import json, sys
cfg = json.load(sys.stdin)
for name, svc in cfg["services"].items():
    for p in svc.get("ports", []):
        if p.get("host_ip") != "127.0.0.1":
            print(name, p.get("published"))
')
[ -z "$unbound" ] && pass ports-localhost-only || { echo "$unbound"; fail ports-localhost-only; }
