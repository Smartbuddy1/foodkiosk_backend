#!/usr/bin/env bash
# Run on the API host as the deployment user.
set -euo pipefail
cd "$(dirname "$0")"
api=${1:?Usage: bash setup-private-api.sh API_PRIVATE_IP WEB_PRIVATE_IP}
web=${2:?Missing frontend private IP}
python3 - "$api" "$web" <<'PY'
from ipaddress import IPv4Address
import sys
for value in sys.argv[1:]:
    ip = IPv4Address(value)
    if not ip.is_private or ip.is_loopback or ip.is_unspecified or str(ip) != value:
        sys.exit("Use private IPv4 addresses")
PY
ip -o -4 addr show | awk '{split($4,a,"/");print a[1]}' | grep -Fxq "$api" || {
    echo "The API IP is not on this host." >&2
    exit 1
}
curl --noproxy '*' -fsS --max-time 8 http://127.0.0.1:4010/api/health |
  python3 -c 'import sys,json; h=json.load(sys.stdin); sys.exit(0 if h.get("ok") and h.get("service")=="food-kiosk-api" else "Food API health check failed")'
sudo nginx -t
tls=/etc/nginx/foodkiosk-tls
conf=/etc/nginx/conf.d/foodkiosk-internal.conf
tmp=$(mktemp -d)
trap 'rm -f "$tmp/backend.conf"; rmdir "$tmp"' EXIT
sed -e "s/@API_IP@/$api/g" -e "s/@WEB_IP@/$web/g" private-api.conf.in > "$tmp/backend.conf"
new=0
if sudo test -e "$conf"; then
    sudo cmp -s "$conf" "$tmp/backend.conf" || { echo "Existing $conf differs. Review it first."; exit 1; }
else
    if [[ -n $(ss -H -ltn 'sport = :4011') ]]; then
        echo "Port 4011 is already in use."
        exit 1
    fi
    new=1
fi
sudo install -d -m 0700 "$tls"
if ! sudo test -e "$tls/server.key" && ! sudo test -e "$tls/server.crt"; then
    sudo openssl req -x509 -newkey rsa:3072 -nodes -days 365 -sha256 \
        -subj '/CN=food-api.internal' -addext 'subjectAltName=DNS:food-api.internal' \
        -keyout "$tls/server.key" -out "$tls/server.crt"
fi
sudo chmod 600 "$tls/server.key"
sudo openssl x509 -in "$tls/server.crt" -noout -checkend 0 -enddate
if (( new )); then
    sudo install -m 0644 "$tmp/backend.conf" "$conf"
fi
if ! sudo nginx -t || ! sudo systemctl reload nginx; then
    if (( new )); then sudo rm -f "$conf"; fi
    exit 1
fi
pin=$(sudo openssl x509 -in "$tls/server.crt" -outform DER | sha256sum | cut -d ' ' -f1)
echo "Run in the updated frontend checkout on the web host:"
echo "bash deploy/connect-food-api.sh $api $pin"
