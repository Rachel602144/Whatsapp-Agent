#!/usr/bin/env bash
# Installs and starts (or updates) the resort bot on an Ubuntu server. Safe to run again after every change.
#   sudo bash deploy/setup.sh
set -euo pipefail
cd "$(dirname "$0")"

say() { printf '\n==> %s\n' "$1"; }
fail() { printf '\nERROR: %s\n' "$1" >&2; exit 1; }

[ "$(id -u)" = "0" ] || fail "Run it with sudo: sudo bash deploy/setup.sh"
[ -s ../server/.env ] || fail "server/.env is missing. Send it from your computer first."

total_memory_mb=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)
if [ "$total_memory_mb" -lt 3500 ] && [ -z "$(swapon --show --noheadings)" ]; then
  say "Adding 2 GB of swap, so building doesn't run out of memory"
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile > /dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

if ! docker compose version > /dev/null 2>&1; then
  say "Installing Docker"
  curl -fsSL https://get.docker.com -o /tmp/get-docker.sh
  sh /tmp/get-docker.sh > /dev/null
fi

if [ ! -f .env ]; then
  [ -n "${CERTIFICATE_EMAIL:-}" ] || fail "CERTIFICATE_EMAIL is not set."
  say "Creating this server's own passwords and web address"
  public_ip=$(curl -fsS --max-time 10 https://checkip.amazonaws.com | tr -d '[:space:]')
  [[ "$public_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Could not find this server's public IPv4 address."
  # SITE_ADDRESS can later be changed to your own domain. Then run this script again.
  umask 077
  cat > .env <<SETTINGS
SITE_ADDRESS=${SITE_ADDRESS:-${public_ip//./-}.sslip.io}
CERTIFICATE_EMAIL=$CERTIFICATE_EMAIL
POSTGRES_PASSWORD=$(openssl rand -hex 24)
SESSION_SECRET=$(openssl rand -hex 32)
SETTINGS
fi
chmod 600 .env
# From here on the saved file decides. An empty value from the command line would override it.
unset CERTIFICATE_EMAIL SITE_ADDRESS

# The app runs as user 1000 inside its container and must be able to read the keys. Nobody else should.
chown 1000:1000 ../server/.env
chmod 600 ../server/.env
mkdir -p ../backups
chmod 700 ../backups

# Changes when the keys file changes, so new keys restart the app.
KEYS_CHECKSUM=$(sha256sum ../server/.env | cut -c1-16)
export KEYS_CHECKSUM

say "Building and starting. The first time takes a few minutes"
if ! docker compose up -d --build --wait --wait-timeout 180; then
  docker compose logs --tail 30 app
  fail "Something did not start. The last lines above say why."
fi

run_sql() { docker compose exec -T database psql --no-psqlrc --username resort --dbname resort_agent "$@"; }

if [ -s ../resort-settings.sql ]; then
  # Only before the first real guest, so this can never wipe live chats or bookings.
  existing=$(run_sql --tuples-only --no-align --command "select (select count(*) from contacts) + (select count(*) from bookings)")
  if [ "$existing" != "0" ]; then
    say "Skipping the settings import: this server already has $existing guest and booking records"
  else
    say "Importing your rooms, prices and settings"
    {
      echo "truncate app_settings, room_types, event_spaces, catering_packages, price_overrides restart identity cascade;"
      cat ../resort-settings.sql
    } | run_sql --quiet --single-transaction --set ON_ERROR_STOP=1 --output /dev/null || fail "The import failed. Nothing was changed."
    run_sql --tuples-only --no-align --command "select 'Imported ' || count(*) || ' room types, ' || (select count(*) from event_spaces) || ' venues, ' || (select count(*) from catering_packages) || ' packages, ' || (select count(*) from price_overrides) || ' special dates' from room_types"
  fi
  rm -f ../resort-settings.sql
fi

site_address=$(grep '^SITE_ADDRESS=' .env | cut -d= -f2)
say "Checking https://$site_address"
for _ in $(seq 1 30); do
  if curl -fsS --max-time 5 "https://$site_address/healthz" > /dev/null 2>&1; then
    printf '\nREADY\n  Dashboard:         https://%s\n  Webhook for Meta:  https://%s/webhooks/whatsapp\n' "$site_address" "$site_address"
    exit 0
  fi
  sleep 4
done
docker compose logs --tail 20 https
fail "The bot is running, but https://$site_address does not answer yet. Check that ports 80 and 443 are open in the server's firewall."
