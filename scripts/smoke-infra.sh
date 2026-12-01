#!/usr/bin/env bash
# Smoke test for the local infra stack. Run after `docker compose up -d --wait`.
set -euo pipefail
cd "$(dirname "$0")/.."

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; exit 1; }
check() { # check <name> <cmd...>
  local name=$1; shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

check convex-backend-version curl -fsS http://127.0.0.1:3210/version

code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3211/ || true)
[ "$code" != "000" ] && pass convex-http-actions-reachable || fail convex-http-actions-reachable

check convex-dashboard curl -fsS http://127.0.0.1:6791
check n8n-healthz curl -fsS http://127.0.0.1:5678/healthz
check mailpit-api curl -fsS http://127.0.0.1:8025/api/v1/info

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
