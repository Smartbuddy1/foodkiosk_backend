# Food Kiosk backend

Express, Socket.IO and Prisma run on the API EC2. SQLite persists in the
Compose database volume mounted at `/data`. Run one API replica. The web
application deploys from `Smartbuddy1/foodkiosk_frontend`.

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

Set `API_HOST` in `.env` to the dedicated Food API DNS hostname. In
`runtime.env`, set `CLIENT_URL` and `CORS_ORIGIN` to the frontend HTTPS
origin (for example `https://aaryainnovtech.com`, without the subpath or
trailing slash). Set `JWT_SECRET` to a random secret of at least 32
characters and set the three Razorpay settings for the intended merchant
environment. Generate independent secrets with `openssl rand -hex 48`.
The webhook secret must match the one configured in Razorpay.

```bash
sudo docker compose -f compose.yaml -f compose.nginx.yaml up -d --build --wait api
curl -fsS http://127.0.0.1:4010/api/health
```

The health JSON identifies `food-kiosk-api`. The default host binding is
127.0.0.1:4010. Override `FOOD_API_PORT` in .env if that port is in use.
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
Create the first super admin once. Substitute the owner's email; enter a
14-72 character password at the prompt:

```bash
sudo -v
read -rs -p "Super admin password " ADMIN_PASSWORD
echo
printf '%s' "$ADMIN_PASSWORD" | sudo docker compose exec -T api node bootstrap.mjs owner@example.com
unset ADMIN_PASSWORD
```

Set up Razorpay QR Codes and the HTTPS `/api/payments/webhook` callback with
the matching webhook secret. Use `qr_code.credited` and retain
`payment.captured` for existing checkouts. Set the Windows device's
`KIOSK_API_URL` to the Food API origin plus `/api`.

## Updates

Take a verified backup before upgrading. From `deploy/backend`, a SQLite online
backup can be made with the following commands. Keep a protected off-host copy.

```bash
umask 077
mkdir -p ~/backups
stamp=$(date -u +%Y%m%dT%H%M%SZ)
sudo docker compose exec -T api sqlite3 /data/food.db ".backup '/data/backup-$stamp.db'"
sudo docker compose exec -T api sqlite3 "/data/backup-$stamp.db" 'PRAGMA integrity_check'
sudo docker compose cp "api:/data/backup-$stamp.db" "$HOME/backups/food-$stamp.db"
```

After the integrity check returns `ok` and the backup has been saved, run
`git pull --ff-only`, repeat the API-only Compose command above, then check
health. Keep the runtime env and database volume across deployments.
Migrations run at API startup.

For local backend tests with Node 24, run `npm ci --include=dev`,
`npm -w server run prisma:generate` and `npm test`. Tests use a temporary DB.
