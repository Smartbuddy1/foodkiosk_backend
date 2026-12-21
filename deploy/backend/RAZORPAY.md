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
| Payment events | `payment.captured`, `payment.failed` |
| Order event | `order.paid` |
| Secret | A dedicated, random secret stored in the operator's password manager |

Select those three events. If the dashboard omits `qr_code.credited`, skip it.
An existing subscription to that event can stay. The [payment events](https://razorpay.com/docs/webhooks/payments/)
and [order event](https://razorpay.com/docs/webhooks/orders/) use the same URL.
For a direct UPI payment the backend resolves the QR using the payment ID
and checks the captured payment, amount and currency against the exact QR.
A failed attempt can be retried while the QR is open. It cannot reverse a
successful order. The existing kiosk poll covers delayed notifications.
Live UPI QR access is still required to create the code.

Prepare the new webhook secret now. If payments are disabled on the backend,
wait until step 4 succeeds before enabling webhook delivery on the Dashboard.
A disabled Food API returns HTTP 503. Keep the same secret in both places.

The public URL uses the existing web proxy. The API receives POST
`/api/payments/webhook` with the original JSON bytes and Razorpay signature.
A GET from a browser cannot test this endpoint. See [QR event payloads](https://razorpay.com/docs/webhooks/qr-codes/)
and [signature verification](https://razorpay.com/docs/webhooks/validate-test/).
Keep the webhook secret distinct from the API key secret. Never put either on a
kiosk, in the frontend, in Git, in chat or on a command line.

## 2. Prepare the backend EC2

Use an idle period and the existing deployment account. Stop if any command fails.
Check the current Food database backup and record the current Git commit first.
Review [the kiosk rollout guide](KIOSK-1.2.md) and any pending migrations
before restart. The API applies migrations automatically.
Keep the database EC2, network routes and existing environment intact.

### Edit the single backend environment

On the backend EC2, use the existing checkout and deployment user. From
`deploy/backend` run the following in a private SSH session.

```bash
git rev-parse HEAD &&
git pull --ff-only origin main &&
python3 setup-razorpay.py edit
```

The tool shows the runtime path selected by Compose. This installation uses
`~/.config/food-kiosk/runtime.env`. All application settings stay together,
including `DATABASE_URL`, `JWT_SECRET`, origins, any Redis URL and the payment
settings. Keep the existing path in the Compose `.env` unchanged.

The editor shows every backend secret. Close screen sharing and avoid
screenshots or recorded sessions. Nano edits a private temporary copy of
the entire file. Missing payment fields are added to the editor. Update
the existing lines once each and keep the other values intact. For a first
activation leave payments off until the access check succeeds.

```dotenv
PAYMENTS_ENABLED=false
RAZORPAY_KEY_ID=
RAZORPAY_KEY_SECRET=
RAZORPAY_WEBHOOK_SECRET=
```

Paste the complete `rzp_live_` ID and API secret from the Food merchant's
[Live API keys](https://razorpay.com/docs/payments/dashboard/account-settings/api-keys/).
Use the separate Dashboard webhook secret on the last line. Use single-line
values without apostrophes or backslashes. Single quotes around each secret
keep dollar signs literal. In nano press Ctrl+O, Enter, then Ctrl+X. Exit
without saving to cancel. The tool backs up the old runtime privately,
installs the edited file and removes the temporary copy. No separate
Razorpay environment file is needed. If payments are already on and you
edit a credential, the tool checks Live QR access before replacing the
active settings. A failed check leaves the active file intact.

### Check saved values and enable

```bash
python3 setup-razorpay.py enable
```

This reads the saved values without prompts. It checks for missing values
and repeated pastes, checks Live QR read access, then writes the payment
fields with `PAYMENTS_ENABLED=true` on success. On failure, the file remains
as saved in the editor. Correct a value with `edit` or retry `enable` after
merchant activation. Keep the current API running until the check passes.

If the tool reports a double paste, review the saved field privately.

```bash
python3 setup-razorpay.py enable --review-paste
```

For each exact repeat, compare the two lengths shown with the original
credential from your secure records. Type `1` only if one copy matches the
original, or `2` if the entire saved value is intentional. Press Enter to
cancel if unsure. Never paste a secret into this choice prompt. The tool
checks only the chosen values. It saves changes only after QR access passes.
The webhook secret must still match the value in the Razorpay Dashboard.

The original `python3 setup-razorpay.py configure` remains available for
hidden prompts. It verifies QR access before asking for the webhook secret
twice. Both methods use the same backend file.

### Interpret a failed check

A QR HTTP 400 can have several causes. The tool maps known error details to
fixed messages and never prints a raw response. If the error mentions the
optional `count` filter, it retries the documented QR list once without that filter.

When the QR check fails with HTTP 400, 401, 403 or 404, the tool checks the
same credentials once against the [Payments API](https://razorpay.com/docs/api/payments/fetch-all-payments/).
It reads only the Payments HTTP status and creates no payment or QR code.

- Both APIs return 401. Confirm that the Live ID and API secret belong to
  the same active pair. Check merchant access restrictions if the pair is correct.
- Payments API OK, QR still failing. The Payments endpoint accepted the
  credentials. Keep the keys and contact [Razorpay Support](https://razorpay.com/support/)
  from the Food merchant account. Include the time, both HTTP statuses and
  `GET /v1/payments/qr_codes`. Ask them to confirm that Live UPI QR Codes are
  enabled for single-use, fixed-amount kiosk payments. After activation,
  run `python3 setup-razorpay.py enable` again if you saved the values with `edit`.

A failed access check leaves the runtime file unchanged. Do not restart the
API until configuration is saved. Before rolling a lost key, identify every
application using that merchant so the transition can be coordinated.
If an error persists, report only the diagnostic text. Never paste a key into
a shell command, chat or screenshot.

The enable command checks [QR read access](https://razorpay.com/docs/api/qr-codes/fetch-all/)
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

## 5. Enable the webhook and test a paired kiosk before opening it to customers

Create or update the Live webhook from step 1. Verify the URL, events and secret.

1. Use the Windows Food Kiosk Pilot and the installed receipt printer. Enter
   `https://aaryainnovtech.com/foodkiosk/` as the site. Leave the API field
   blank for the current proxy. Use the kiosk ID and one-time passcode from
   Super Admin for a new Windows 1.2.0 pilot. Preserve the existing device
   profile on upgrade. Verify the agent version before restricting products.
2. Verify the assigned restaurant, printer and menu. Review an order.
   The kiosk has no coupon, card, cash or simulated payment option. It should
   display the exact INR amount and a single-use UPI QR lasting three minutes.
3. Cancel an unpaid QR. No paid order, kitchen ticket or receipt should appear.
4. With operator approval, pay one low-value order on the physical kiosk.
   This transfers real money. Confirm the merchant and amount before paying.
   Look for the captured payment and a successful payment.captured delivery in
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
