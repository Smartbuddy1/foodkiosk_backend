# Food Kiosk 1.2.0 rollout

Use the existing backend, database and frontend EC2 hosts. Leave the database
address, existing runtime settings, public paths and payment credentials intact.
This update does not require switching payment mode or creating a new merchant.

## 1. Backend EC2 first

Schedule an idle window. Finish outstanding QR payments and receipts. Check a
current database backup and record the current backend and frontend commits.
Review pending Prisma migrations before the API restarts. The following uses the
existing private API behind Nginx. Keep the actual checkout path and Compose
files used by your running deployment.

```bash
cd /var/www/foodkiosk_backend/deploy/backend &&
git rev-parse HEAD &&
git pull --ff-only origin main &&
sudo docker compose -f compose.yaml -f compose.nginx.yaml up -d --build --no-deps --wait api &&
curl -fsS https://aaryainnovtech.com/foodkiosk/api/health
```

The API startup applies migration `202612210001_kiosk_profiles` to the connected
database. It adds shop display and kiosk setup settings and storage for public
display images. Existing device UUIDs, keys, orders and product records remain
in place. Existing kiosks default to the full shop catalog, a 60-second session
timeout and no screensaver. Check the existing payment mode after deployment.
See RAZORPAY.md only if separately enabling the shared merchant.

## 2. Frontend EC2

Deploy the production web build with the admin included. Use the kit's
03-Frontend-EC2/DEPLOY.txt or the frontend repository README. Preserve the
existing food-config.js. Test a browser session with simulated checkout.

## 3. Windows and admin

Upgrade the unsigned pilot only where Windows policy allows it. For an
existing pilot, finish payments and printing, exit at the idle screen and
install 1.2.0 under the same Windows account. Keep the encrypted device
profile. Do not run a second copy. For a new device create a kiosk under
Super Admin, then enter the ID and its one-time 10-digit passcode in setup.
The signed agent has a separate app identity. Use a trusted signed build
where required. Do not disable Windows protection.

Use agent 1.2.0 or later before selecting a restricted menu. Older agents
do not send the kiosk ID to the web view and will still display the shared
menu. The server enforces product selection on both quotes and orders.

Verify one kiosk, including the local printer, menu, inactivity reset,
shop logo and order flow, before the rest. Test re-pairing only with an
idle device. A new passcode expires in 24 hours. Issuing it replaces a
previous unused code. Redeeming it replaces the old device key. An online
device must be closed for 30 seconds before replacement. Pending payments
and unprinted paid tickets prevent the exchange.

## Recovery

Pause new orders and reconcile all pending payments first. Restore the
previous frontend assets and index, then the previous API image if needed.
Retain the additive schema and media. Keep the new API when relying on
per-kiosk restrictions. An older API cannot enforce those rules. Restore
the previous pilot only under the same account with its original profile
and compatible API. Reissue a passcode if a completed exchange was lost.
