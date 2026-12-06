#!/usr/bin/env bash
# One-time move of a stack set up before closure task C6 onto C6's compose layout (owner decision D13). Run it from the
# repo, with the stack still up as it was. Compose refuses the new file until this script finishes (LENDLOOP_C6_LAYOUT),
# so nothing else can start n8n on the new, empty database first.
#   0. Checks, changing nothing: the compose project's n8n-postgres runs on <project>_n8n-pg with n8n as its superuser,
#      n8n has an owner account, and <project>_n8n-db doesn't exist yet. Uses docker, not compose, which needs step 1.
#   1. Adds the secrets C6 introduced to .env (gen-secrets.sh --add-missing, which never makes the stack's own keys, and
#      since closure task C6b also writes secrets/ from .env) and sets .env and .env.local to mode 600. Rehearsed with
#      C6's compose file only: on a stack set up before C6, run this from C6's commit, then move to C6b (README).
#   2. Stops n8n and its runners, records every n8n table's row count, backs up n8n's database with pg_dump to backups/
#      (gitignored), and stops if the dump lacks one of n8n's core tables.
#   3. Starts Postgres on a new volume, <project>_n8n-db, where init.sql makes the superuser `postgres` (verifier at
#      600,000 iterations) and an n8n role that is not one (100,000, the most n8n's client accepts). Checks it is empty.
#   4. Restores the dump as n8n, all or nothing, so n8n owns everything in its database.
#   5. Before n8n starts: checks the roles and verifiers, every table's row count against step 2's, and the owner.
#   6. Recreates every container on the new layout, then checks n8n's setup screen is closed. On a failure from here,
#      it stops n8n and its runners again.
#   7. Writes LENDLOOP_C6_LAYOUT=c6 to .env, which lets compose run the new file.
# Why a new cluster rather than ALTER ROLE: n8n's role is the old cluster's bootstrap superuser, which Postgres won't
# demote. <project>_n8n-pg is never touched. The way back, at any step, removes containers and never volumes: with the
# docker-compose.yml from before C6 (saved as backups/docker-compose.pre-c6.yml), `docker compose up -d --force-recreate
# --remove-orphans`. A failure prints it, and how to try again; until then, compose commands on that stack need
# `-f backups/docker-compose.pre-c6.yml --project-directory .`. Keep n8n-pg until the integration suite passes: under
# the new file, `docker compose down -v` removes n8n-db, the migrated data (it also removed n8n-pg on one throwaway run
# and not on another), and `docker volume prune` deletes n8n-pg, which no container uses once this has run.
# Refuses without --yes, outside a git checkout (no way back to save), when the running stack was started from another
# directory, or on a checkout with closure task C6b's compose file. Rehearsed on throwaway projects (2026-12-03). Never
# prints a secret.
set -euo pipefail
[ "${1:-}" = --yes ] || { echo "usage: bash scripts/migrate-c6.sh --yes (it moves n8n to a new database: read the steps at its top first)" >&2; exit 2; }
cd "$(dirname "$0")/.."
repo=$(pwd -P)
# Rehearsed with C6's compose file only. Closure task C6b's needs secrets/ and recreates more than this script checks.
! grep -q 'LENDLOOP_SECRET_FILES' docker-compose.yml || {
  echo "migrate-c6: this checkout has closure task C6b's compose file. Run this from C6's commit (git checkout cf6a4cb), then move to C6b as the README says; nothing was changed" >&2
  exit 1
}
umask 077

# The compose project, as compose names it: COMPOSE_PROJECT_NAME, else .env's, else this directory's name.
project=${COMPOSE_PROJECT_NAME:-$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env 2>/dev/null | tail -n 1)}
[ -n "$project" ] || project=$(basename "$PWD" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-')
export COMPOSE_PROJECT_NAME=$project
export LENDLOOP_C6_LAYOUT=c6 # this script's own compose commands only; .env gets it in step 7
n8n=${LENDLOOP_N8N_URL:-http://127.0.0.1:5678}
old_volume=${project}_n8n-pg
new_volume=${project}_n8n-db
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p backups

refuse() { echo "migrate-c6: $*" >&2; exit 1; } # before anything changed

# The way back needs the compose file from before C6: the parent of the commit that added this script. It is printed
# with the repo's absolute path, so it works from any directory.
pre_c6=backups/docker-compose.pre-c6.yml
c6=$(git log --diff-filter=A --format=%H -1 -- scripts/migrate-c6.sh 2>/dev/null || true)
[ -n "$c6" ] && git show "$c6^:docker-compose.yml" > "$pre_c6" 2>/dev/null || {
  rm -f "$pre_c6"
  refuse "no git history for scripts/migrate-c6.sh here, so the compose file from before C6 can't be saved for the way back: run this from a git checkout of the repo"
}
in_repo="cd $(printf '%q' "$repo") &&"
way_back="$in_repo docker compose -p $project -f $pre_c6 --project-directory . up -d --force-recreate --remove-orphans"

started=false
stop_n8n() { # says what happened: a failed stop can leave n8n running on the new database
  $started || return 0
  if docker compose stop n8n n8n-runners >/dev/null 2>&1; then
    echo "migrate-c6: n8n and its runners are stopped" >&2
  else
    echo "migrate-c6: stopping n8n FAILED, so it may still be running on $new_volume: docker stop ${project}-n8n-1 ${project}-n8n-runners-1" >&2
  fi
}
way_back_help() {
  echo "migrate-c6: $old_volume is untouched. The way back (removes containers, never volumes): $way_back" >&2
  echo "migrate-c6: until a retry finishes, compose commands on this stack need -f $pre_c6 --project-directory ." >&2
  if docker volume inspect "$new_volume" >/dev/null 2>&1; then
    echo "migrate-c6: to try again after the way back: docker volume rm $new_volume (never $old_volume), then $in_repo bash scripts/migrate-c6.sh --yes" >&2
  fi
}
fail() { echo "migrate-c6: $*" >&2; stop_n8n; way_back_help; exit 1; }
trap 'echo "migrate-c6: stopped at line $LINENO" >&2; stop_n8n; way_back_help' ERR

# 0. Checks, changing nothing.
[ -e .env ] || refuse "no .env here: run this from the repo of the stack to move"
! grep -q '^LENDLOOP_C6_LAYOUT=.' .env || refuse ".env holds LENDLOOP_C6_LAYOUT: this stack is on the C6 layout already"
pg=$(docker ps --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=n8n-postgres" --format '{{.Names}}')
[ -n "$pg" ] || refuse "no running n8n-postgres in compose project $project: start the stack as it was (or set COMPOSE_PROJECT_NAME), then run this again. After a part-way run, that is the way back: $way_back"
# The stack's .env and keys are this directory's: refuse a stack compose started from another checkout.
started_in=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$pg")
[ -n "$started_in" ] && [ "$(cd "$started_in" 2>/dev/null && pwd -P)" = "$repo" ] || refuse "compose project $project was started from '$started_in', not $repo: run this from that checkout"
volume=$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Name}}{{end}}{{end}}' "$pg")
[ "$volume" != "$new_volume" ] || refuse "n8n-postgres runs on $new_volume, the C6 layout's volume, but .env lacks LENDLOOP_C6_LAYOUT: an earlier run stopped part-way. n8n's data is still in $old_volume. Run the way back ($way_back), then docker volume rm $new_volume (never $old_volume), then this script again"
[ "$volume" = "$old_volume" ] || refuse "n8n-postgres's data volume is '$volume', not $old_volume: not a stack this script knows"
[ "$(docker exec "$pg" psql -U n8n -d n8n -tAc "select rolsuper from pg_roles where rolname = 'n8n'")" = t ] || refuse "n8n's role is not the superuser of $old_volume's cluster: not the layout this script moves"
owner_sql="select count(*) from \"user\" where \"roleSlug\" = 'global:owner' and (password is not null or \"lastActiveAt\" is not null)"
[ "$(docker exec "$pg" psql -U n8n -d n8n -tAc "$owner_sql")" = 1 ] || refuse "n8n has no owner account: create it first (README §3), then run this again"
! docker volume inspect "$new_volume" >/dev/null 2>&1 || refuse "$new_volume exists already, from an earlier attempt: docker volume rm $new_volume (never $old_volume), then run this again"

# 1. The new secrets, then modes (ASVS 13.3.2).
# .env, the layout before the secrets split (gen-secrets.sh's default is secrets/compose.env since then).
LENDLOOP_ENV_FILE=.env bash scripts/gen-secrets.sh --add-missing || refuse "gen-secrets.sh --add-missing refused (above); nothing was changed"
chmod 600 .env
[ ! -e .env.local ] || chmod 600 .env.local

# 2. With nothing writing: row counts, the backup, and a look inside it. Counts are table names and numbers only.
docker compose stop n8n-runners n8n
counts_sql="select tablename || ' ' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', tablename), false, true, '')))[1]::text from pg_tables where schemaname = 'public' order by tablename"
counts=backups/n8n-$stamp.counts
docker exec "$pg" psql -U n8n -d n8n -tAc "$counts_sql" > "$counts"
[ -s "$counts" ] || fail "no table counts read from $old_volume"
dump=backups/n8n-$stamp.dump
docker exec "$pg" pg_dump -U n8n -d n8n --format=custom > "$dump"
toc=$(docker exec -i "$pg" pg_restore --list < "$dump")
for table in workflow_entity credentials_entity user settings project project_relation shared_workflow shared_credentials migrations; do
  grep -q "TABLE DATA public $table " <<<"$toc" || fail "$dump holds no data for $table: stopping before Postgres changes"
done

# 3. The new cluster; --wait holds until init.sql is done and Postgres listens on TCP. It must start empty.
docker compose up -d --wait n8n-postgres
new_sql() { docker compose exec -T n8n-postgres psql -U "$1" -d "$2" -tAc "$3"; }
[ "$(new_sql postgres n8n "select count(*) from pg_tables where schemaname = 'public'")" = 0 ] || fail "$new_volume already holds tables in n8n's database"

# 4. The restore, all or nothing.
docker compose exec -T n8n-postgres pg_restore -U n8n -d n8n --no-owner --no-privileges --exit-on-error --single-transaction < "$dump"

# 5. Checks before n8n starts. Only a verifier's algorithm and iteration count is read, never a salt or key.
roles=$(new_sql postgres postgres "select string_agg(rolname || ' ' || rolsuper || ' ' || case when rolpassword like 'SCRAM-SHA-256\$%' then split_part(rolpassword, ':', 1) else 'not SCRAM' end, ', ' order by rolname) from pg_authid where rolpassword is not null")
[ "$roles" = 'n8n false SCRAM-SHA-256$100000, postgres true SCRAM-SHA-256$600000' ] || fail "unexpected roles: $roles"
new_sql n8n n8n "$counts_sql" > "$counts.after" || fail "could not read the row counts after the restore"
diff "$counts" "$counts.after" >&2 || fail "row counts differ after the restore (the lines above)"
[ "$(new_sql n8n n8n "$owner_sql")" = 1 ] || fail "n8n's owner account is missing after the restore"

# 6. Everything on the new layout.
started=true
docker compose up -d --wait --force-recreate
settings=$(curl -sf -m 10 "$n8n/rest/settings" || true)
[[ $settings == *'"showSetupOnFirstLoad":false'* ]] || fail "n8n shows its owner setup screen"

# 7. Done: compose may now run the new file.
[ -z "$(tail -c 1 .env)" ] || echo >> .env
echo "LENDLOOP_C6_LAYOUT=c6" >> .env
started=false
trap - ERR
echo "migrated: n8n kept its owner and every table's row count ($(wc -l < "$counts" | tr -d ' ') tables)"
echo "next: bash scripts/smoke-infra.sh, then npm run test:integration. Once it passes, delete $dump, $counts* and the old"
echo "volume (docker volume rm $old_volume): copies of n8n's personal data (docs/security/data-classification.md)."
echo "Never run docker compose down -v on this stack: it removes $new_volume, n8n's data now."
