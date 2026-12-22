# Food Kiosk backend

Express, Socket.IO and Prisma run on the API EC2. Connect the API to its own PostgreSQL database on the database host. The web
application deploys from `Smartbuddy1/foodkiosk_frontend`.

For the installed Windows kiosk, follow the [Razorpay setup and webhook checks](deploy/backend/RAZORPAY.md).
The browser demo never uses a merchant key. All paired restaurants share the configured merchant.

## First deploy on the backend EC2

Use Docker with Compose v2. These commands run the API behind existing Nginx:

```bash
git clone https://github.com/Smartbuddy1/foodkiosk_backend.git ~/foodkiosk_backend
cd ~/foodkiosk_backend/deploy/backend
umask 077
cp -n .env.example .env
cp -n runtime.example runtime.env
chmod 600 .env runtime.env
```

With existing Nginx, the API-only Compose command below needs no `API_HOST`.
Set `API_HOST` in `.env` when running the bundled Caddy proxy. In
`runtime.env`, set `CLIENT_URL` and `CORS_ORIGIN` to the frontend HTTPS
origin (for example `https://aaryainnovtech.com`, without the subpath or
trailing slash). Set `JWT_SECRET` to a random secret of at least 32
characters. Generate independent JWT and webhook secrets with `openssl rand -hex 48`.
Use the same webhook secret in Razorpay. Keep all application secrets in this
one backend runtime file. The deployment template starts with payments disabled.
The API defaults to enabled if the flag is omitted, so keep the explicit flag.

For a browser demo with real staff accounts, set `PAYMENTS_ENABLED=false` in
the API runtime file. The three Razorpay settings can then be omitted.
The API rejects payment requests and webhooks with 503 and disables refunds
and QR reconciliation. Keep the production JWT, HTTPS and PostgreSQL settings.
Publish the frontend's `build:demo` for browser-only simulated receipts.
Check for `"paymentsEnabled":false` in the Food health response. To accept
real payments later, run `python3 setup-razorpay.py edit` in `deploy/backend` to
fill the three Razorpay fields in that same file. For a direct scan via desktop
Standard Checkout, run `python3 setup-razorpay.py enable --flow checkout_qr`.
For standalone QR Codes, use `--flow direct_qr`. Confirm API access, then follow the [API rollout and verification steps](deploy/backend/RAZORPAY.md).

Add `DATABASE_URL` to `runtime.env`, including when upgrading from an older
template. Substitute the private host and URL-encoded password:

```dotenv
DATABASE_URL=postgresql://food_kiosk_app:ENCODED_PASSWORD@DB_PRIVATE_HOST:5432/food_kiosk?schema=public&sslmode=require
```

This release initializes an empty Food database with a PostgreSQL baseline.
The app role must own the Food database or have permission to create tables
in its target schema. Existing SQLite data requires a separate data transfer.
Prefer a checkout outside the Nginx document root. For an existing checkout
under a website directory, store runtime secrets outside it. Set
`FOOD_RUNTIME_ENV_FILE` in the Compose `.env` to the absolute path of the
private runtime file. The default is `runtime.env` alongside compose.yaml.

```bash
sudo docker compose -f compose.yaml -f compose.nginx.yaml up -d --build --wait api
curl -fsS http://127.0.0.1:4010/api/health
```

The health JSON identifies `food-kiosk-api`. The default host binding is
127.0.0.1:4010. Override `FOOD_API_PORT` in .env if that port is in use.
### Private connection from the web EC2

For the shared site's subpath deployment with Nginx on each EC2, keep Docker
on 127.0.0.1:4010. Allow TCP 4011 on the API instance only from the private
web host address. Run this once from `deploy/backend`, replacing both IPs.

```bash
bash setup-private-api.sh API_PRIVATE_IP WEB_PRIVATE_IP
```

The script checks Food health, creates a dedicated one-year TLS certificate,
and configures a private Nginx listener restricted to the web host. It tests
Nginx before reload. Run the printed command in the updated frontend checkout.
Keep the key on the API host. Plan certificate replacement before the printed
expiry date, including the trusted certificate on the web host. The scripts
stop if existing Food configuration files differ. For rollback, remove the
web site's Food API include first, then disable `foodkiosk-internal.conf`
and run `sudo nginx -t && sudo systemctl reload nginx` on the respective hosts.

### Dedicated hostname alternative

Configure DNS and TLS for the Food API hostname. In that hostname's HTTPS
Nginx server block, use this location with the chosen port:

```nginx
location / {
    proxy_pass http://127.0.0.1:4010;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
}
```

Check `sudo nginx -t` before reloading. Verify the public `/api/health`.

### First account
Create the first super admin once from `deploy/backend`. Substitute the
owner's email. Enter a unique 6-72 character password twice at the hidden
prompts. Use a long password for this privileged account. The helper uses
the Nginx Compose deployment and requires noninteractive sudo access to Docker.

```bash
bash create-super-admin.sh owner@example.com
```

For the shared site, use the public webhook endpoint
`https://aaryainnovtech.com/foodkiosk/api/payments/webhook`. The proxy forwards
it to `/api/payments/webhook`. Select `payment.captured`, `payment.failed` and `order.paid` in Live mode.
`qr_code.credited` is optional. UPI captures are matched to the Razorpay order or standalone QR
on the server and the kiosk continues checking the gateway while waiting. The 1.2.1 Windows pilot uses
the existing Food website and API proxy automatically.

## Updates

The client catalog release adds `menu_photos` and `users.session_version`
through Prisma migrations. Back up the database and deploy this API before
the matching web build. Include photo storage in backup capacity planning.
The client admin can manage its own menu. Products used by existing orders
must be marked sold out instead of deleted. Password changes require the
current password and revoke previous sign-ins for that account.

Before upgrades, back up the Food database with a compatible PostgreSQL client.
For example, run the following on the database host with a local PostgreSQL
administrator account:

```bash
umask 077
mkdir -p ~/backups
backup=~/backups/food_kiosk-$(date -u +%Y%m%dT%H%M%SZ).dump
sudo -u postgres pg_dump -Fc -d food_kiosk > "$backup" && pg_restore -l "$backup" > /dev/null
```

Keep a protected off-host copy and test restores into a disposable database.
Pull the release with `git pull --ff-only`, repeat the API-only Compose command
above and check health. Prisma applies pending migrations at startup.

For backend tests with Node 24, use `npm ci --include=dev`,
`npm -w server run prisma:generate` and `npm test`. Set `TEST_DATABASE_URL`
to a development PostgreSQL database before testing. The suite migrates a
randomly named schema there and removes it after the tests.


## Project management upgrade

Back up the Food database first and deploy the API before the web UI.
Migration `202612160004_projects` preserves existing kiosk IDs and pairing hashes.
It creates a Default Project for each client with kiosks. New devices require
an active client and matching active project. Suspend existing clients and
disable previously used kiosks to preserve history.

See [Kiosk 1.2 rollout](deploy/backend/KIOSK-1.2.md) before deploying shop branding,
inactivity, kiosk ID and passcode setup, or product selection. In 1.2.1 Super Admin
chooses the kiosk ID and 10-digit passcode. The setup response omits secrets.
Deploy the API before the matching admin. Already paired agents keep working
until an operator explicitly replaces their credentials.

## Managed Food RC application updates

Deploy this API first. The compose startup runs Prisma migration
`202612220001_rc_releases`. It adds kiosk file hashes, signed release storage
and per-kiosk rollout tracking in the existing Food database. No new environment
variables are needed. Back up the database before the deployment.

The installer and API pin the same Food RC signing public key. The private
signing key stays on the release workstation. Only Super Admin can publish
or manage a rollout. The API and kiosk verify the signed application bundle,
including the target version and source digest. Selected devices poll through
the existing HTTPS API using their paired device key. The agent checks the
welcome screen, printer, payments and outstanding receipts before restart.

Install 1.2.3-rc.1 once on older pilots, then choose the next signed
`.foodrelease` in **Super Admin > Kiosk Updates**. Test one device and check
for Installed before adding other devices. Pause, resume or cancel before
Applying. A failed trial reports Rolled back. Keep API and kiosk copies of
`rc-protocol.cjs` identical. Application releases exclude the updater,
dependencies, native binaries, system settings and device credentials.

## Optional signed Windows feed notices for the separate production agent

The separate Windows production agent uses its configured HTTPS feed and verifies the Windows
installer signature. The portal can request an immediate feed check from
selected agents. All packaged agents also check at startup and hourly. This
feature does not restrict distribution of the feed to selected machines.

1. On a trusted release workstation generate an Ed25519 key once and keep it
   in a private directory outside the repository. For example, run
   `openssl genpkey -algorithm ED25519 -out /private/path/food-notice.pem`
   with restrictive permissions. Keep this separate from the Windows signing certificate.
2. Publish the publisher-signed NSIS installer, blockmap and latest.yml to
   the configured feed. Verify the published version on a pilot device.
3. From this checkout on the workstation run
   `node deploy/sign-release.mjs /private/path/food-notice.pem 1.2.3`
   with the actual version. The script signs the version notice and prints
   the public setting. Add only that FOOD_RELEASE_PUBLIC_KEY line to the
   API runtime environment and recreate the API container when configuring
   or rotating the key. Publishing stays disabled without that setting.
4. In Kiosk Updates select the generated .foodrelease file and the target
   kiosks. Check release history against the reported agent versions.
   The notice indicates the expected version. The feed determines the actual
   version offered. The signature on the notice covers only the version.
   Installation requires the packaged Windows agent and its idle window.
