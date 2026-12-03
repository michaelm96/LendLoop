#!/usr/bin/env bash
# One-time move of a stack set up before closure task C6 onto C6's compose layout (owner decision D13). Run it from the
# repo with the stack still up as it was, before any other `docker compose` command on the new compose file: an `up`
# first would start n8n on the new, empty database (the old one stays in n8n-pg, but this script then refuses).
#   1. Adds the secrets C6 introduces to .env (gen-secrets.sh --add-missing) and sets .env and .env.local to mode 600.
#   2. Checks n8n's role is still the old superuser, counts n8n's workflows and credentials, stops n8n and its runners,
#      and backs up n8n's database with pg_dump to backups/ (gitignored). Stops if the dump lacks n8n's tables.
#   3. Starts Postgres on a new volume, n8n-db, where init.sql makes the superuser `postgres` and an n8n role that is
#      not one, both with SCRAM verifiers at 100,000 iterations. The old volume, n8n-pg, is not touched: the way back.
#   4. Restores the dump as n8n, so n8n owns everything in its database, as on a fresh install.
#   5. Recreates every container on the new layout: networks, Mailpit's login and proxy, n8n's settings.
#   6. Checks the roles and verifiers, n8n's owner account, and the workflow and credential counts against step 2's.
# Why a new cluster rather than ALTER ROLE: n8n's role is the cluster's bootstrap superuser, which Postgres won't demote.
# The way back, at any step: check out the previous docker-compose.yml and run `docker compose up -d --force-recreate`,
# which mounts n8n-pg again. Keep n8n-pg until satisfied: `docker compose down -v` removes it too, as it removes every
# volume of the project. Rehearsed by hand on a throwaway project (2026-12-03), not run by this script there.
# Refuses to run without --yes. Never prints a secret.
set -euo pipefail
[ "${1:-}" = --yes ] || { echo "usage: bash scripts/migrate-c6.sh --yes (it moves n8n to a new database: read the steps at its top first)" >&2; exit 2; }
cd "$(dirname "$0")/.."
n8n=${LENDLOOP_N8N_URL:-http://127.0.0.1:5678}
trap 'echo "migrate-c6: stopped at line $LINENO; the old volume n8n-pg is untouched" >&2' ERR
umask 077

# 1. New secrets, then modes (ASVS 13.3.2). Compose refuses the new file without the new secrets, so this comes first.
bash scripts/gen-secrets.sh --add-missing
chmod 600 .env
[ ! -e .env.local ] || chmod 600 .env.local

# 2. Still the old layout? Then the backup, with nothing writing to the database.
docker compose ps --status running --services | grep -qx n8n-postgres || { echo "n8n-postgres is not running: start the stack as it was, then run this again" >&2; exit 1; }
old_sql() { docker compose exec -T n8n-postgres psql -U n8n -d n8n -tAc "$1"; }
[ "$(old_sql "select rolsuper from pg_roles where rolname = 'n8n'")" = t ] || { echo "n8n's role is not a superuser: this stack is already on the C6 layout" >&2; exit 1; }
counts_sql="select (select count(*) from workflow_entity) || ' workflows, ' || (select count(*) from credentials_entity) || ' credentials'"
before=$(old_sql "$counts_sql")
docker compose stop n8n-runners n8n
mkdir -p backups
dump="backups/n8n-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T n8n-postgres pg_dump -U n8n -d n8n --format=custom > "$dump"
toc=$(docker compose exec -T n8n-postgres pg_restore --list < "$dump")
for table in workflow_entity credentials_entity; do
  grep -q "TABLE DATA public $table " <<<"$toc" || { echo "$dump holds no data for $table: stopping before Postgres changes" >&2; exit 1; }
done

# 3. The new cluster; --wait holds until init.sql is done and Postgres listens on TCP.
docker compose up -d --wait n8n-postgres

# 4. The restore, all or nothing.
docker compose exec -T n8n-postgres pg_restore -U n8n -d n8n --no-owner --no-privileges --exit-on-error --single-transaction < "$dump"

# 5. Everything on the new layout.
docker compose up -d --wait --force-recreate

# 6. Checks. Only the verifiers' algorithm and iteration count are read, never a salt or key.
roles=$(docker compose exec -T n8n-postgres psql -U postgres -tAc \
  "select string_agg(rolname || ' ' || rolsuper || ' ' || split_part(rolpassword, ':', 1), ', ' order by rolname) from pg_authid where rolpassword is not null")
[ "$roles" = 'n8n false SCRAM-SHA-256$100000, postgres true SCRAM-SHA-256$100000' ] || { echo "unexpected roles: $roles" >&2; exit 1; }
after=$(docker compose exec -T n8n-postgres psql -U n8n -d n8n -tAc "$counts_sql")
[ "$after" = "$before" ] || { echo "n8n had $before before and has $after now" >&2; exit 1; }
settings=$(curl -sf -m 10 "$n8n/rest/settings" || true)
[[ $settings == *'"showSetupOnFirstLoad":false'* ]] || { echo "n8n shows its owner setup screen: the owner account did not come back" >&2; exit 1; }
echo "migrated: n8n kept its owner, $after; backup in $dump"
echo "next: bash scripts/smoke-infra.sh, then npm run test:integration. Once satisfied, remove the old volume (docker volume ls | grep n8n-pg)."
