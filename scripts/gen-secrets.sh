#!/usr/bin/env bash
# Writes secrets/compose.env with every compose secret and the C6 layout marker, at mode 600 in secrets/ (mode 700,
# gitignored): compose reads it through scripts/compose, and Next.js, which loads every root .env*, never sees it (ASVS
# 13.3.2). On the dev stack also secrets/convex-admin.env, the Convex URL with an empty admin key for you to fill in, and
# .env.local from its example for the Clerk keys (README §2), both at mode 600. Refuses to overwrite compose.env or
# secrets/. With --add-missing (scripts/migrate-c6.sh, the move to closure task C6b's layout, and scripts/test-stack.sh)
# it appends only the secrets C6 added that an existing env file lacks, changes nothing it has, never writes the layout
# marker, and refuses if the file lacks one of the stack's own keys: a new one would not match the stack's data. A key
# set to an empty value counts as missing.
# Then, either way, the compose secret files (C6b): each a byte-for-byte copy of the env file's value, with no newline,
# in secrets/ (each file 644, as the containers read them as different users), then the LENDLOOP_SECRET_FILES marker
# compose waits for. With --add-missing every check runs before anything is changed.
# Never prints a value. Needs openssl, and docker for Mailpit's login hash.
# The dev stack's secrets/ by default; scripts/test-stack.sh points it at the test stack's own (LENDLOOP_SECRETS_DIR and
# LENDLOOP_ENV_FILE=<dir>/compose.env, U1), so the two stacks never share a key. LENDLOOP_ENV_FILE=.env reads a stack set
# up before the split (scripts/migrate-c6.sh, the C6b move; README §1); scripts/migrate-env-split.sh then moves it.
set -euo pipefail
command -v openssl >/dev/null || { echo "openssl required" >&2; exit 1; }
cd "$(dirname "$0")/.."
secrets=${LENDLOOP_SECRETS_DIR:-secrets}
env=${LENDLOOP_ENV_FILE:-$secrets/compose.env}
[[ $secrets =~ ^secrets[A-Za-z0-9._-]*$ ]] && { [ "$env" = "$secrets/compose.env" ] || [ "$env" = .env ]; } || { echo "LENDLOOP_SECRETS_DIR must name a secrets* directory in the repo root, and LENDLOOP_ENV_FILE its compose.env (or .env, before the split)" >&2; exit 2; }
# A root .env (or any file Next.js loads) would hold every compose secret where its server can read it (ASVS 13.3.2): only the
# pre-split upgrade, --add-missing on an existing one, may name such a file.
if [[ ${env##*/} =~ ^\.env($|\.local$|\.production|\.development) ]] && [ "${1:-}" != --add-missing ]; then
  echo "refusing to write compose secrets to $env, a file Next.js loads: a fresh run writes secrets/compose.env (README §1)" >&2; exit 2
fi
has() { [ -e "$env" ] && grep -q "^$1=." "$env"; }
# Every line that sets the key, in any form compose honours: KEY=, `KEY: value`, `export KEY=`, indented, spaces around
# `=`. Compose takes the last of several, so anything but one plain KEY= line could hide the value the running stack uses.
lines() { grep -cE "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:]" "$env" || true; }

# The compose secret files n8n, its runners and Postgres read (*_FILE). Each holds exactly the value compose passed from
# .env before C6b: a changed N8N_ENCRYPTION_KEY would lock n8n out of every stored credential. So: the key's last line,
# as compose reads .env; only plain lowercase hex, the only form this script has ever written (anything else would need
# a guess at how compose read it); printf '%s', no newline; an existing file is compared, never rewritten.
# scripts/check-secret-files.sh then compares them with what the running containers hold, before they are recreated.
files="n8n-encryption-key:N8N_ENCRYPTION_KEY n8n-db-password:POSTGRES_PASSWORD postgres-superuser-password:POSTGRES_SUPERUSER_PASSWORD n8n-runners-auth-token:N8N_RUNNERS_AUTH_TOKEN"
value_of() { sed -n "s/^$1=//p" "$env" | tail -n 1; }
check_files() { # every value the env file holds is plain hex and matches any file already written; changes nothing
  for pair in $files; do
    file=$secrets/${pair%%:*} key=${pair#*:}
    has "$key" || continue # only POSTGRES_SUPERUSER_PASSWORD on a stack set up before C6, which this run makes
    value=$(value_of "$key")
    [[ $value =~ ^[0-9a-f]+$ ]] || { echo "$env's $key is not plain lowercase hex: nothing changed" >&2; exit 1; }
    [ ! -e "$file" ] || printf '%s' "$value" | cmp -s - "$file" || { echo "$file differs from $env's $key: find out which is right before anything starts n8n; nothing changed" >&2; exit 1; }
  done
  unset value
}

case "${1:-}" in
  "")
    # A root .env is a stack set up before the split: a fresh install beside it would leave its secrets where Next.js loads them.
    [ ! -e .env ] || { echo "refusing: a root .env exists: this stack predates the secrets split; run scripts/migrate-env-split.sh --yes (README §1), or the C6/C6b steps first" >&2; exit 1; }
    [ ! -e "$env" ] || { echo "refusing to overwrite $env" >&2; exit 1; }
    [ -z "$(ls -A "$secrets" 2>/dev/null)" ] || { echo "refusing to overwrite $secrets/: it holds files from an earlier install" >&2; exit 1; } ;;
  --add-missing)
    [ -e "$env" ] || { echo "no $env: run scripts/gen-secrets.sh without --add-missing" >&2; exit 1; }
    own="INSTANCE_NAME INSTANCE_SECRET N8N_ENCRYPTION_KEY N8N_RUNNERS_AUTH_TOKEN POSTGRES_PASSWORD"
    # On the C6 layout the cluster has a superuser password: a new one would not match it either.
    if grep -q '^LENDLOOP_C6_LAYOUT=.' "$env"; then own="$own POSTGRES_SUPERUSER_PASSWORD"; fi
    for key in $own; do
      n=$(lines "$key")
      if [ "$n" = 0 ] || { [ "$n" = 1 ] && grep -q "^$key=" "$env" && ! has "$key"; }; then
        echo "$env lacks $key: --add-missing never makes a stack's own keys; restore $env from its backup" >&2; exit 1
      elif [ "$n" != 1 ] || ! has "$key"; then
        echo "$env sets $key more than once, or not as one plain $key=value line (export, indent, spaces, a colon): fix it by hand so one plain line holds the value the stack runs with; nothing changed" >&2; exit 1
      fi
    done
    check_files ;;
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
  has MAILPIT_UI_PASSWORD && has MAILPIT_UI_AUTH || { echo "$env must hold both MAILPIT_UI_PASSWORD and MAILPIT_UI_AUTH, or neither" >&2; exit 1; }
else
  # Both proxies use it (since closure task C6b), so the same line twice: one image, or none at all.
  caddy=$(sed -n 's/^ *image: \(caddy@sha256:[0-9a-f]\{64\}\) .*/\1/p' docker-compose.yml | sort -u)
  [[ $caddy =~ ^caddy@sha256:[0-9a-f]{64}$ ]] || { echo "docker-compose.yml must pin exactly one caddy@sha256 image" >&2; exit 1; }
  mailpit_hash=$(printf '%s\n' "$mailpit_ui_password" | docker run --rm -i --network none "$caddy" caddy hash-password --algorithm bcrypt --bcrypt-cost 10)
  [[ $mailpit_hash =~ ^\$2a\$10\$[./A-Za-z0-9]{53}$ ]] || { echo "caddy hash-password did not return a cost-10 bcrypt hash" >&2; exit 1; }
fi

# The directory first: on the split layout the env file lives in it.
mkdir -p "$secrets"
chmod 700 "$secrets"
[ ! -s "$env" ] || [ -z "$(tail -c 1 "$env")" ] || echo >> "$env" # a last line without a newline would swallow the first name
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
} >> "$env"
chmod 600 "$env"
echo "wrote $env"

check_files # again, now that the env file holds every value: before the first file is written
for pair in $files; do
  file=$secrets/${pair%%:*} key=${pair#*:}
  if [ ! -e "$file" ]; then
    value=$(value_of "$key") # checked above; assigned first, as a failed $(...) inside printf's arguments wouldn't stop
    printf '%s' "$value" > "$file"
  fi
  # 644 inside the 700 directory: Postgres reads its files as uid 999 (init.sql runs after the entrypoint's gosu), n8n and
  # its runners as 1000, and a bind-mounted file keeps its own mode; the directory keeps other host users out.
  chmod 644 "$file"
done
unset value
# Not a secret: without it `docker compose up` refuses, naming this script, so no stack starts before the files exist.
grep -q '^LENDLOOP_SECRET_FILES=.' "$env" || echo "LENDLOOP_SECRET_FILES=c6b" >> "$env"
echo "wrote the compose secret files in $secrets/"
# The dev stack's operator files, on a fresh install only. The test stack's admin file is scripts/test-stack.sh's: it
# knows the test Convex's URL, and a dev URL there could point a test at the dev stack.
if [ "${1:-}" = "" ] && [ "$secrets" = secrets ]; then
  if [ ! -e "$secrets/convex-admin.env" ]; then
    printf 'CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210\nCONVEX_SELF_HOSTED_ADMIN_KEY=\n' > "$secrets/convex-admin.env"
    chmod 600 "$secrets/convex-admin.env"
    echo "wrote $secrets/convex-admin.env: add the Convex admin key (README §2)"
  fi
  if [ ! -e .env.local ]; then
    cp .env.local.example .env.local
    chmod 600 .env.local
    echo "wrote .env.local from .env.local.example: add the Clerk keys (README §2)"
  fi
fi
# ADMIN_ASSERTION_KEY (7.4.2): the Next server signs admin assertions with it and Convex verifies them, so it lives in the
# server's env file, never under a NEXT_PUBLIC_ name: .env.local on the dev stack (Next.js loads it), the stack's own
# compose.env on any other (playwright.config.ts hands the test stack's to the E2E server). scripts/setup-automation.sh
# copies it into the Convex env. Made when that file holds no 64-hex value (a fresh install, or --add-missing on an
# older stack); any other line naming it is replaced. Through a temp file beside it (mode 600), so a failure leaves it whole.
server_env=$env
[ "$secrets" != secrets ] || server_env=.env.local
if [ -e "$server_env" ] && ! grep -qE '^ADMIN_ASSERTION_KEY=[0-9a-f]{64}$' "$server_env"; then
  admin_assertion_key=$(openssl rand -hex 32)
  [[ $admin_assertion_key =~ ^[0-9a-f]{64}$ ]] || { echo "openssl rand returned no key" >&2; exit 1; }
  kept=$(mktemp "$server_env.XXXXXX")
  { grep -vE '^[[:space:]]*(export[[:space:]]+)?ADMIN_ASSERTION_KEY[[:space:]]*[=:]' "$server_env" || [ $? = 1 ]; echo "ADMIN_ASSERTION_KEY=$admin_assertion_key"; } > "$kept"
  mv "$kept" "$server_env"
  unset admin_assertion_key
  echo "wrote ADMIN_ASSERTION_KEY to $server_env: run scripts/setup-automation.sh to install it in Convex, then restart the Next server"
fi
