#!/usr/bin/env bash
# Writes .env with every compose secret and the C6 layout marker, and .env.local from its example for you to fill in
# (README §2), both at mode 600 (ASVS 13.3.2). Refuses to overwrite .env. With --add-missing (scripts/migrate-c6.sh) it
# appends only the secrets closure task C6 added that an existing .env lacks, changes nothing it has, never writes the
# layout marker, and refuses if .env lacks one of the stack's own keys: a new one would not match the stack's data.
# A key set to an empty value counts as missing. Never prints a value. Needs openssl, and docker for Mailpit's login hash.
set -euo pipefail
command -v openssl >/dev/null || { echo "openssl required" >&2; exit 1; }
cd "$(dirname "$0")/.."
has() { [ -e .env ] && grep -q "^$1=." .env; }
case "${1:-}" in
  "") [ ! -e .env ] || { echo "refusing to overwrite .env" >&2; exit 1; } ;;
  --add-missing)
    [ -e .env ] || { echo "no .env: run scripts/gen-secrets.sh without --add-missing" >&2; exit 1; }
    for key in INSTANCE_NAME INSTANCE_SECRET N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN POSTGRES_PASSWORD; do
      has "$key" || { echo ".env lacks $key: --add-missing never makes a stack's own keys; restore .env from its backup" >&2; exit 1; }
    done ;;
  *) echo "usage: bash scripts/gen-secrets.sh [--add-missing]" >&2; exit 2 ;;
esac
umask 077
# Generated before they are written: a failure inside a $(...) in echo's arguments would not stop the script and would
# write an empty value.
instance_secret=$(openssl rand -hex 32)
n8n_encryption_key=$(openssl rand -hex 32)
n8n_runners_auth_token=$(openssl rand -hex 32)
postgres_password=$(openssl rand -hex 24)
postgres_superuser_password=$(openssl rand -hex 24)
mailpit_ui_password=$(openssl rand -hex 24)

# Mailpit's login, user lendloop: the password, for the operator and the integration tests, and its bcrypt hash at cost
# 10, which compose hands Mailpit as its auth file. The Caddy image docker-compose.yml pins makes the hash, reading the
# password on stdin, with no network.
mailpit_hash=""
if has MAILPIT_UI_PASSWORD || has MAILPIT_UI_AUTH; then
  has MAILPIT_UI_PASSWORD && has MAILPIT_UI_AUTH || { echo ".env must hold both MAILPIT_UI_PASSWORD and MAILPIT_UI_AUTH, or neither" >&2; exit 1; }
else
  caddy=$(sed -n 's/^ *image: \(caddy@sha256:[0-9a-f]\{64\}\) .*/\1/p' docker-compose.yml)
  [ -n "$caddy" ] || { echo "no caddy@sha256 image in docker-compose.yml" >&2; exit 1; }
  mailpit_hash=$(printf '%s\n' "$mailpit_ui_password" | docker run --rm -i --network none "$caddy" caddy hash-password --algorithm bcrypt --bcrypt-cost 10)
  [[ $mailpit_hash =~ ^\$2a\$10\$[./A-Za-z0-9]{53}$ ]] || { echo "caddy hash-password did not return a cost-10 bcrypt hash" >&2; exit 1; }
fi

[ ! -s .env ] || [ -z "$(tail -c 1 .env)" ] || echo >> .env # a last line without a newline would swallow the first name
{
  has INSTANCE_NAME || echo "INSTANCE_NAME=lendloop"
  has INSTANCE_SECRET || echo "INSTANCE_SECRET=${instance_secret}"
  has N8N_ENCRYPTION_KEY || echo "N8N_ENCRYPTION_KEY=${n8n_encryption_key}"
  has N8N_RUNNERS_AUTH_TOKEN || echo "N8N_RUNNERS_AUTH_TOKEN=${n8n_runners_auth_token}"
  has POSTGRES_PASSWORD || echo "POSTGRES_PASSWORD=${postgres_password}" # n8n's database role
  has POSTGRES_SUPERUSER_PASSWORD || echo "POSTGRES_SUPERUSER_PASSWORD=${postgres_superuser_password}"
  has MAILPIT_UI_PASSWORD || echo "MAILPIT_UI_PASSWORD=${mailpit_ui_password}"
  has MAILPIT_UI_AUTH || echo "MAILPIT_UI_AUTH='lendloop:${mailpit_hash}'" # single quotes: compose reads the $ literally
  # Not a secret: compose refuses to run without it, so a stack set up before C6 can't start on this file by accident.
  if [ "${1:-}" = "" ]; then echo "LENDLOOP_C6_LAYOUT=c6"; fi
} >> .env
chmod 600 .env
echo "wrote .env"
if [ ! -e .env.local ]; then
  cp .env.local.example .env.local
  chmod 600 .env.local
  echo "wrote .env.local from .env.local.example: fill it in (README §2)"
fi
