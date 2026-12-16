#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
email=${1:?Usage: bash create-super-admin.sh owner@example.com}

while true; do
  IFS= read -r -s -p "New Super Admin password (6-72 characters): " pass </dev/tty
  echo
  if (( ${#pass} < 6 || ${#pass} > 72 )) || [[ $pass == *[[:space:]] ]]; then
    echo "Use 6-72 characters without trailing spaces."
    continue
  fi
  IFS= read -r -s -p "Confirm password: " confirm </dev/tty
  echo
  if [[ $pass == "$confirm" ]]; then
    break
  fi
  echo "Passwords differ. Try again."
done

printf '%s' "$pass" | sudo -n docker compose -f compose.yaml -f compose.nginx.yaml \
  exec -T api node bootstrap.mjs "$email"
