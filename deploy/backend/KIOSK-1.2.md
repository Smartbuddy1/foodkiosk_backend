# Food Kiosk 1.2.1 rollout

Use the existing backend, database and frontend EC2 hosts. Leave the database
address, existing runtime settings, public paths and payment credentials intact.
This update does not require switching payment mode or creating a new merchant.

## 1. Backend EC2 first

Schedule an idle window. Finish outstanding QR payments and receipts. Check a
current database backup and record the current backend and frontend commits. Back up the Food database on the
database EC2 as described in [the backup instructions](RAZORPAY.md#2-prepare-the-backend-ec2).
The 1.2.1 admin and API must be deployed together. An older admin cannot
register a device without an operator-selected ID and passcode.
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
install 1.2.1 under the same Windows account. Keep the encrypted device
profile. Do not run a second copy.

- For a new machine, use Super Admin > Kiosks > Assign Kiosk. Select the
  active client and project, enter a name, choose a unique Kiosk ID and
  enter your own 10-digit Kiosk Passcode. Register the kiosk. The API
  stores a hash and does not return a passcode or a key to the admin.
- For a machine already registered, including one with an exposed key,
  finish all payments and receipts, close the old app for at least 30 seconds
  and use Service > Set ID and passcode. Saving revokes the old device
  credential immediately and keeps the same kiosk record and order history.
- Run the new pilot and enter only the ID and passcode. Choose Connect kiosk.
  If already paired, open Configure kiosk from the Windows Start menu for a
  replacement. The app uses the existing Food website and API proxy.
  Newly paired devices start when the Windows user signs in.
- Install the Windows receipt driver and print a test page. The app prefers
  a unique receipt printer. For multiple receipt queues set the intended one
  as the Windows default. If no receipt model is recognized the app uses the
  default physical queue. A missing or offline printer blocks payment.
  An upgrade retains the printer and startup settings of an existing profile.


The signed agent has a separate app identity. Use a trusted signed build
where required. Do not disable Windows protection.

Use agent 1.2.0 or later before selecting a restricted menu. Older agents
do not send the kiosk ID to the web view and will still display the shared
menu. The server enforces product selection on both quotes and orders.

Verify one kiosk, including the local printer, menu, inactivity reset,
shop logo and order flow, before the rest. Test re-pairing only with an
idle device. Passcodes expire on first use or after 24 hours. A new passcode
also replaces any previous unused passcode. Pending payments and unprinted
paid tickets prevent credential replacement. Use Service to replace a lost code.

## Recovery

Pause new orders and reconcile all pending payments first. Restore the
previous frontend assets and index, then the previous API image if needed.
Retain the additive schema and media. Keep the new API when relying on
per-kiosk restrictions. An older API cannot enforce those rules. Restore
the previous pilot only under the same account with its original profile
and compatible API. Reissue a passcode if a completed exchange was lost.
