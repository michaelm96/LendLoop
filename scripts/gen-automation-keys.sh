#!/usr/bin/env bash
# Appends the two Convex <-> n8n HMAC keys and their key IDs to .env (run gen-secrets.sh first). Never prints a key.
# LENDLOOP_ENV_FILE points it at another stack's env file (scripts/test-stack.sh: .env.test).
set -euo pipefail
command -v openssl >/dev/null || { echo "openssl required" >&2; exit 1; }
cd "$(dirname "$0")/.."
env=${LENDLOOP_ENV_FILE:-.env}
[[ $env =~ ^\.env[A-Za-z0-9._-]*$ ]] || { echo "LENDLOOP_ENV_FILE must name a .env* file in the repo root" >&2; exit 2; }
[ -f "$env" ] || { echo "$env missing: run scripts/gen-secrets.sh first" >&2; exit 1; }
! grep -qE '^LENDLOOP_(C2N|N2C)_' "$env" || { echo "refusing: $env already has LENDLOOP_* keys" >&2; exit 1; } # not the LENDLOOP_ markers gen-secrets.sh writes
umask 077
[ -z "$(tail -c 1 "$env")" ] || echo >> "$env" # a last line without a newline would swallow the first key name
# Generated before the heredoc: a failure inside a heredoc's $(...) would not stop the script and would write an empty value.
c2n_key=$(openssl rand -hex 32)
n2c_key=$(openssl rand -hex 32)
cat >> "$env" <<EOT
LENDLOOP_C2N_KEY=${c2n_key}
LENDLOOP_N2C_KEY=${n2c_key}
LENDLOOP_C2N_KEY_ID=c2n-1
LENDLOOP_N2C_KEY_ID=n2c-1
EOT
chmod 600 "$env"
echo "appended LENDLOOP_C2N_KEY, LENDLOOP_N2C_KEY and their key IDs to $env"
