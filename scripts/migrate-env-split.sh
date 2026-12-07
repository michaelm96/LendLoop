#!/usr/bin/env bash
# One-time move of a stack set up before the secrets split onto it (ASVS 13.3.2, 15.2.5): compose's values leave the
# root .env and the Convex admin key leaves .env.local, the two files Next.js loads. Run it from the repo of the stack,
# on C6b's layout (README §1), after a pg_dump of n8n's database. It changes no value, so no container is recreated:
#   1. Backs up .env and .env.local to backups/env-split-<time>.* (gitignored, mode 600).
#   2. Copies .env, byte for byte, to secrets/compose.env (mode 600), and moves the CONVEX_SELF_HOSTED_URL and
#      CONVEX_SELF_HOSTED_ADMIN_KEY lines from .env.local to secrets/convex-admin.env (mode 600).
#   3. Removes .env. The brief's single COMPOSE_ENV_FILES line would be dead weight: docker compose 5.6 ignores that
#      variable in .env (probed 2026-12-06), so compose reads the file through scripts/compose instead.
#   4. Checks that compose resolves the same configuration from secrets/compose.env as it did from .env (a fingerprint
#      of `docker compose config`, never printed). On any difference or failure, or a Ctrl-C, TERM or hang-up, it puts
#      every file back.
# Then use scripts/compose for docker compose and scripts/convex.sh for the Convex CLI. The next
# `bash scripts/setup-automation.sh` installs the HMAC keys it finds and removes them from secrets/compose.env.
# Refuses without --yes, with no .env, once split, off C6b's layout, or when .env sets a COMPOSE_* variable (compose
# reads those from .env only: moving one could rename the project, onto new, empty volumes). Never prints a value.
set -euo pipefail
[ "${1:-}" = --yes ] || { echo "usage: bash scripts/migrate-env-split.sh --yes (read the steps at its top first)" >&2; exit 2; }
cd "$(dirname "$0")/.."
umask 077
refuse() { echo "migrate-env-split: $*; nothing was changed" >&2; exit 1; }

earlier=""
if compgen -G 'backups/env-split-*' >/dev/null; then earlier="; an earlier run's backups are in backups/ (env-split-*)"; fi
[ -f .env ] || refuse "no .env: this stack is split already, or was never set up$earlier"
[ ! -e secrets/compose.env ] && [ ! -e secrets/convex-admin.env ] || refuse "secrets/compose.env exists, or secrets/convex-admin.env: this stack is split already$earlier"
grep -q '^LENDLOOP_SECRET_FILES=.' .env || refuse ".env lacks LENDLOOP_SECRET_FILES: move the stack to C6b's layout first (README §1)"
! grep -qE '^[[:space:]]*(export[[:space:]]+)?COMPOSE_' .env || refuse ".env sets $(grep -oE 'COMPOSE_[A-Z_]+' .env | head -n 1): compose reads it from .env only. Export it in your shell instead, then run this again"
# What compose resolves now, from .env alone (an exported COMPOSE_ENV_FILES would replace it).
before=$(env -u COMPOSE_ENV_FILES docker compose config | shasum) || refuse "docker compose config fails on .env as it is"

# 1. Backups.
stamp=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p backups
cp .env "backups/env-split-$stamp.env"
chmod 600 "backups/env-split-$stamp.env"
if [ -e .env.local ]; then
  cp .env.local "backups/env-split-$stamp.env.local"
  chmod 600 "backups/env-split-$stamp.env.local"
fi
rest=""
put_back() {
  trap - ERR INT TERM HUP # once: a second signal mid-restore must not start it again
  [ -z "$rest" ] || rm -f "$rest"
  cp "backups/env-split-$stamp.env" .env
  [ ! -e "backups/env-split-$stamp.env.local" ] || cp "backups/env-split-$stamp.env.local" .env.local
  rm -f secrets/compose.env secrets/convex-admin.env
  echo "migrate-env-split: $*; every file is put back as it was (backups in backups/env-split-$stamp.*)" >&2
  exit 1
}
trap 'put_back "stopped at line $LINENO"' ERR
trap 'put_back "interrupted"' INT TERM HUP

# 2. The values, unchanged.
cp .env secrets/compose.env
chmod 600 secrets/compose.env
admin='^CONVEX_SELF_HOSTED_(URL|ADMIN_KEY)='
if [ -e .env.local ]; then
  grep -E "$admin" .env.local > secrets/convex-admin.env || [ $? = 1 ]
  rest=$(mktemp .env.local.XXXXXX)
  grep -vE "$admin" .env.local > "$rest" || [ $? = 1 ]
  mv "$rest" .env.local # mode 600 from mktemp
else
  : > secrets/convex-admin.env
fi
chmod 600 secrets/convex-admin.env
# Next.js's dotenv also reads `export NAME=`, indented, spaced and `NAME: value` lines, which the move above skips.
! grep -q 'CONVEX_SELF_HOSTED_ADMIN_KEY' .env.local 2>/dev/null || put_back ".env.local still names CONVEX_SELF_HOSTED_ADMIN_KEY on a line that isn't one plain NAME=value line: make it one, then run this again"

# 3 and 4.
rm .env
after=$(docker compose --env-file secrets/compose.env config | shasum) || put_back "docker compose config fails on secrets/compose.env"
[ "$after" = "$before" ] || put_back "compose resolves another configuration from secrets/compose.env"
trap - ERR INT TERM HUP
echo "migrated: compose's values are in secrets/compose.env, the Convex admin key in secrets/convex-admin.env; no container changed"
[ -s secrets/convex-admin.env ] || echo "secrets/convex-admin.env is empty: .env.local held no admin key. Add it as README §2 says"
echo "next: scripts/compose up -d --wait (applies the images this checkout pins, README §1), bash scripts/smoke-infra.sh,"
echo "then bash scripts/setup-automation.sh (it removes the HMAC keys from the host)."
echo "From now on: scripts/compose for docker compose, bash scripts/convex.sh for the Convex CLI. Delete backups/env-split-$stamp.*"
echo "once both pass: they hold every secret."
