#!/usr/bin/env bash
set -euo pipefail
command -v openssl >/dev/null || { echo "openssl required" >&2; exit 1; }
cd "$(dirname "$0")/.."
[ ! -e .env ] || { echo "refusing to overwrite .env" >&2; exit 1; }
umask 077
# Generated before the heredoc: a failure inside a heredoc's $(...) would not stop the script and would write an empty value.
instance_secret=$(openssl rand -hex 32)
n8n_encryption_key=$(openssl rand -hex 32)
n8n_runners_auth_token=$(openssl rand -hex 32)
postgres_password=$(openssl rand -hex 24)
cat > .env <<EOT
INSTANCE_NAME=lendloop
INSTANCE_SECRET=${instance_secret}
N8N_ENCRYPTION_KEY=${n8n_encryption_key}
N8N_RUNNERS_AUTH_TOKEN=${n8n_runners_auth_token}
POSTGRES_PASSWORD=${postgres_password}
EOT
chmod 600 .env
echo "wrote .env"
