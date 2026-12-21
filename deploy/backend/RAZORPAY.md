# Live Razorpay UPI for Food Kiosk

Every paired restaurant on this deployment uses **one Razorpay merchant account**.
The API keeps restaurant menus, kiosk IDs, orders and tickets separate. All funds go
to that account. There is no automatic split or payout to individual restaurants.

## 1. Prepare the merchant and webhook

Confirm Live API access and UPI QR Codes for this merchant. Razorpay documents
UPI QR as an on-demand feature in [Create a QR Code](https://razorpay.com/docs/api/qr-codes/create/).
In the Razorpay Dashboard, switch to **Live** and open **Account & Settings → Webhooks**.
Use the following [webhook settings](https://razorpay.com/docs/webhooks/setup-edit-payments/).

| Setting | Value |
| --- | --- |
| Public HTTPS endpoint | `https://aaryainnovtech.com/foodkiosk/api/payments/webhook` |
| QR event | `qr_code.credited` |
| Legacy checkout event | `payment.captured` |
| Secret | A dedicated, random secret stored in the operator's password manager |

The public URL uses the existing web proxy. The API receives POST
`/api/payments/webhook` with the original JSON bytes and Razorpay signature.
A GET from a browser cannot test this endpoint. See [QR event payloads](https://razorpay.com/docs/webhooks/qr-codes/)
and [signature verification](https://razorpay.com/docs/webhooks/validate-test/).
Keep the webhook secret distinct from the API key secret. Never put either on a
kiosk, in the frontend, in Git, in chat or on a command line.

## 2. Prepare the backend EC2

Use an idle period and the existing deployment account. Stop if any command fails.
Check the current Food database backup and record the current Git commit first.
This release adds no migrations. The API container will apply any unrelated
pending migrations already present, so review those before restarting.
Keep the database EC2, network routes and existing environment intact.

In the existing backend checkout, use the actual path on that host.

```bash
cd /var/www/foodkiosk_backend/deploy/backend &&
git rev-parse HEAD &&
git pull --ff-only origin main &&
python3 setup-razorpay.py configure
```

The interactive tool reads the existing `runtime.env` or the literal
`FOOD_RUNTIME_ENV_FILE` configured in this directory's `.env`. Check the
displayed path. Enter the Live key ID, Live key secret, then the same webhook
secret twice. Input is hidden. Use a single-line webhook secret without
apostrophes or backslashes. No keys are bundled.

The tool checks [QR read access](https://razorpay.com/docs/api/qr-codes/fetch-all/)
without creating a QR or charge. It saves a private rollback copy under
`~/.local/state/food-kiosk/` and replaces only the three payment credentials
and the `PAYMENTS_ENABLED` flag. Keep the backup outside the web root.

## 3. Update the frontend EC2

Use the regular build. It runs the real flow in the paired Windows agent and
the simulated flow in a normal browser. The dedicated demo-only build blocks
installed kiosks. Save the current web entry outside the served directory.

```bash
cd ~/foodkiosk_frontend &&
git pull --ff-only origin main &&
npm ci --include=dev &&
npm run build &&
backup=$(mktemp -d "$HOME/food-web-XXXXXXXX") &&
cp /var/www/foodkiosk/index.html "$backup/" &&
echo "$backup" &&
sudo rsync -a --exclude='/food-config.js' --exclude='/index.html' client/dist/ /var/www/foodkiosk/ &&
sudo rsync -a client/dist/index.html /var/www/foodkiosk/index.html
```

If using the prebuilt installation kit, its 03-Frontend-EC2 folder provides
the equivalent publish step. Use one method. Preserve the existing API routing.
Confirm that the browser still displays a sample menu and simulated payment.

## 4. Activate and verify on the backend EC2

From the same backend deploy/backend directory, recreate only the API.

```bash
sudo docker compose -f compose.yaml -f compose.nginx.yaml up -d --build --no-deps --wait api &&
python3 setup-razorpay.py verify
```

The verifier checks QR read access, the public API's Live mode and a signed
non-payment probe routed through the public webhook. It sends no customer data
and creates no order. This checks the secret and the proxy path. Razorpay
Dashboard registration and a real capture still need an operator check.

## 5. Test a paired kiosk before opening it to customers

1. Use the Windows Food Kiosk Pilot and the installed receipt printer. Enter
   `https://aaryainnovtech.com/foodkiosk/` as the site. Leave the API field
   blank for the current proxy. Use the kiosk pairing key from Super Admin.
   A paired pilot on the new web build needs no EXE change. Use the website
   update check on its idle welcome screen or reopen the app while idle.
2. Verify the assigned restaurant, printer and menu. Review an order.
   The kiosk has no coupon, card, cash or simulated payment option. It should
   display the exact INR amount and a single-use UPI QR lasting three minutes.
3. Cancel an unpaid QR. No paid order, kitchen ticket or receipt should appear.
4. With operator approval, pay one low-value order on the physical kiosk.
   This transfers real money. Confirm the merchant and amount before paying.
   Look for the captured payment and a successful QR webhook delivery in
   Razorpay, a matching order in the correct restaurant, one kitchen order,
   one token and one printed receipt. Check the admin payments report.
5. If the connection drops after payment, verify the original transaction
   before retrying. Preserve the pending QR. The API also checks the gateway
   when the webhook is delayed. Never mark an order paid from a screenshot.

## Recovery

Pause new orders. Resolve in-flight payments before disabling the API's payment
mode or changing merchant keys. If configuration fails before restart the
running API remains unchanged. To return to the previous settings restore the
specific protected runtime backup to the displayed file with mode 0600 and
its original ownership, then recreate the API using step 4. Do not replace
other runtime changes made since the backup. If rolling back the website,
restore the saved index last and retain the old assets and food-config.js.
