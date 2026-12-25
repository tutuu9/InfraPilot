#!/bin/sh
# Creates .env and the secret files. Runs again without changing what already exists.
set -eu
cd "$(dirname "$0")"

# The directory keeps other users out; the files inside must be readable for the unprivileged
# users in the containers.
mkdir -p secrets
chmod 700 secrets

secret() {
  if [ -s "secrets/$1" ]; then return; fi
  "$2" >"secrets/$1"
  chmod 644 "secrets/$1"
  echo "created secrets/$1"
}
password() { openssl rand -base64 24 | tr '+/' '-_'; }
key() { openssl rand -hex 32; }

secret database_password password
secret owner_password password
secret runner_token password
secret command_key key
for optional in telegram_bot_token local_api_key; do
  if [ ! -e "secrets/$optional" ]; then
    : >"secrets/$optional"
    chmod 644 "secrets/$optional"
  fi
done

if [ ! -e .env ]; then
  cp .env.example .env
  echo "created .env: set PUBLIC_URL, SITE_ADDRESS and OWNER_EMAIL"
fi
