#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
[ ! -e .env ] || { echo "refusing to overwrite .env" >&2; exit 1; }
umask 077
cat > .env <<EOT
INSTANCE_NAME=lendloop
INSTANCE_SECRET=$(openssl rand -hex 32)
N8N_ENCRYPTION_KEY=$(openssl rand -hex 32)
N8N_RUNNERS_AUTH_TOKEN=$(openssl rand -hex 32)
POSTGRES_PASSWORD=$(openssl rand -hex 24)
EOT
chmod 600 .env
echo "wrote .env"
