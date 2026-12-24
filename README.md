# realtime-server

## Signing in

1. The app's backend asks for a token for its signed-in user. The app secret stays on that server.

   ```sh
   curl -X POST https://realtime.ternsecure.com/v1/tokens -H "Authorization: Bearer $APP_SECRET" \
     -H 'Content-Type: application/json' -d '{"userId":"u1","tenantId":"t1","profile":{"name":"Ann","avatar":"https://..."}}'
   # {"token":"...","expiresAt":"2026-12-24T10:15:00.000Z"}
   ```

   `tenantId` and `profile` are optional. `userId` takes letters, digits and `. _ @ | -`. Errors: 400 invalid body, 401 wrong or revoked secret or disabled app, 429 over the limit, 503 database or Redis unavailable.
2. The browser connects with `auth: { token, clientPublicKey }`: the token, and its NaCl box public key in base64. The server's first event is `session` with `{ serverPublicKey }`; everything after it is encrypted in the `binary` event, except `presence:leave`.

A token works for 15 minutes and is checked on every connect and reconnect. An open connection stays open after that. When a connection is refused, `connect_error` has a `data.code`:

| Code | The client should |
| --- | --- |
| `token_expired` | get a new token and connect again |
| `token_missing`, `token_invalid` | get a new token once; if it is refused too, stop |
| `public_key_invalid` | send a valid `clientPublicKey` |
| `rate_limited`, `server_error` | wait and connect again (socket.io does not retry a refusal by itself) |

The latest `profile` is kept, and a request without one leaves it unchanged. Names and avatars in chat come only from it.

### Chat

Rooms, messages, receipts, and the server API for app backends: [docs/chat-api.md](docs/chat-api.md).

Chat history is in Postgres and has no end date. Messages are encrypted between the client and the server, but are readable in the database and its backups. A deleted message is erased from the database, and from the backups as they expire after 14 days.

### Limits

Presence, chat and Redis data are separate for each app, and for each tenant of an app. Limits per app and minute: `TOKENS_PER_MINUTE` (600), `CONNECTIONS_PER_MINUTE` (1200) and `API_REQUESTS_PER_MINUTE` (600, the server API). Per user and minute: `CHAT_REQUESTS_PER_MINUTE` (120). To change them in production, add them under `environment` in `deploy/compose.prod.yml`.

### Apps and their secrets

On the VM (locally: `docker compose exec realtime-server node dist/cli/apps.js`):

```sh
docker exec ternsecure-ws-server-1 node dist/cli/apps.js                  # all commands
docker exec ternsecure-ws-server-1 node dist/cli/apps.js create "Vogat"   # prints the secret once
```

To replace a secret: `add-key`, change it in the app, then `revoke-key`. A revoked key gets no new tokens; tokens it already got work until they expire.

### Signing keys

Tokens are signed with Ed25519 keys from the Secret Manager secret `realtime-signing-keys`, which the server reads at startup. The first key signs; the others only verify. The public keys are at `/.well-known/jwks.json`. Without a readable secret the server doesn't start, and a deploy goes back to the previous image. Locally, `SIGNING_KEYS=generate` makes a new key at every start.

A GCP admin manages the keys, from a clone of this repo (Cloud Shell works). The private key never touches a file or the screen:

```sh
P=dev-coffeeconnect-v1; S=realtime-signing-keys

# The first key, once
keys="$(node scripts/signing-keys.mjs new)" && gcloud secrets versions add $S --project=$P --data-file=- <<<"$keys"; unset keys

# Rotate: a new key signs, the old one still verifies
keys="$(gcloud secrets versions access latest --secret=$S --project=$P | node scripts/signing-keys.mjs rotate)" \
  && gcloud secrets versions add $S --project=$P --data-file=- <<<"$keys"; unset keys
```

Then restart the server on the VM (`docker restart ternsecure-ws-server-1`). Connected users reconnect with their current token. At least 15 minutes after the restart, run the rotate command again with `retire` instead of `rotate`, restart, and disable the old versions: `gcloud secrets versions list` and `gcloud secrets versions disable`.

If a private key leaked, run `rotate`, then `retire` right away, then restart once. Every token stops working and clients must get a new one.

## Database

The service has its own Postgres database, `ternsecure_realtime`. In production it is a container on the VM, published on `127.0.0.1:5433` only. Prisma's schema, migrations and CLI are in `prisma/`.

`docker compose up --build` starts everything locally with the migrations applied. To run the server outside Docker (Node 24 or later):

```sh
npm install && npm install --prefix prisma
docker compose up -d postgres
# .env: DATABASE_URL=postgresql://ternsecure_realtime:local@localhost:5433/ternsecure_realtime
#       SIGNING_KEYS=generate
npm --prefix prisma run migrate:dev -- --name <what-changed>   # after editing prisma/schema.prisma
```

`migrate:dev` can reset the database it connects to. Use it only with a local one.

`GET /status` answers 503 when Postgres is down. Presence keeps working then, because it uses Redis, but apps can't get new tokens and users can't send or load messages.

### Migrations in production

A deploy runs `prisma migrate deploy` with the new image, then switches the server. Rolling back the image does not undo a migration, so each migration must work with the previous release: add first, remove in a later release.

**A migration failed.** The deploy stops and the old server keeps running. Prisma refuses further deploys (error P3009) until the failed migration is resolved. Read its error in the workflow log and undo by hand whatever it left behind, then on the VM:

```sh
cd /opt/ternsecure-ws
sudo IMAGE_TAG=<failed image tag> docker compose run --rm --no-deps --workdir /app/prisma server \
  node_modules/.bin/prisma migrate resolve --rolled-back <migration name>
```

Fix the migration and deploy again.

### Changing the password

`POSTGRES_PASSWORD` is only read when the volume is created. To change it later, first change it in Postgres (`\password` asks for the new one; 32 or more letters and digits), then update the secret and run the Deploy workflow:

```sh
docker exec -it ternsecure-ws-postgres-1 psql -U ternsecure_realtime -c '\password'
```

### Reading the tables in pgAdmin

pgAdmin runs on the VM and connects to `127.0.0.1`, port `5433`, database `ternsecure_realtime`, with a read-only login. Create the login once, on the VM (`\password` asks for a password):

```sh
docker exec -it ternsecure-ws-postgres-1 psql -U ternsecure_realtime
```

```sql
CREATE ROLE ternsecure_viewer LOGIN CONNECTION LIMIT 20;
GRANT pg_read_all_data TO ternsecure_viewer;
ALTER ROLE ternsecure_viewer SET default_transaction_read_only = on;
ALTER ROLE ternsecure_viewer SET statement_timeout = '30s';
ALTER ROLE ternsecure_viewer SET idle_session_timeout = '1h';
\password ternsecure_viewer
```

Don't use `ternsecure_realtime` in pgAdmin: it is a superuser. All steps: [Browse the realtime-server database in pgAdmin](https://lifesprintcare.atlassian.net/wiki/spaces/ICII/pages/21692460).

### Backups

`deploy/setup-vm.sh` installs a systemd timer that runs `deploy/backup-postgres.sh` every night. Dumps go to `gs://dev-coffeeconnect-v1-realtime-backups/postgres/` and are deleted after 14 days. On the VM:

```sh
systemctl list-timers ternsecure-realtime-backup.timer
sudo systemctl start ternsecure-realtime-backup.service      # back up now
journalctl -u ternsecure-realtime-backup.service -n 20
```

### Restoring a backup

The VM's service account may not be able to read backups, so a GCP admin downloads the dump and copies it to the VM:

```sh
gcloud storage ls gs://dev-coffeeconnect-v1-realtime-backups/postgres/
gcloud storage cp gs://dev-coffeeconnect-v1-realtime-backups/postgres/<file>.dump .
```

Then on the VM. **This replaces the current database**; take a backup first if it still works. Disconnect pgAdmin from the server first: `dropdb` fails while a session is open.

```sh
docker stop ternsecure-ws-server-1
docker exec ternsecure-ws-postgres-1 dropdb -U ternsecure_realtime --maintenance-db postgres --if-exists ternsecure_realtime
docker exec ternsecure-ws-postgres-1 createdb -U ternsecure_realtime --maintenance-db postgres ternsecure_realtime
docker exec -i ternsecure-ws-postgres-1 pg_restore -U ternsecure_realtime -d ternsecure_realtime --exit-on-error < <file>.dump
docker start ternsecure-ws-server-1
curl -s http://127.0.0.1:3000/status
```

### Moving to Cloud SQL later

Stop the server, take a backup, restore it into Cloud SQL, set the `DATABASE_URL` secret in the GitHub `production` environment, and deploy. Then remove the `postgres` service, its steps in `deploy/remote-deploy.sh` and the backup timer.

## Socket.IO Admin UI

Off by default. When it is on, the admin app (`https://realtime-admin.ternsecure.com`) connects to the `/admin` namespace with a username and password. Outside `NODE_ENV=development` it is view only.

| Variable | Value |
| --- | --- |
| `ADMIN_UI_ENABLED` | `true` to turn it on |
| `ADMIN_UI_USERNAME` | required when on |
| `ADMIN_UI_PASSWORD_HASH` | required when on: a bcrypt hash, never the password itself |
| `ADMIN_UI_MODE` | `production`: server totals only (default). `development`: also clients, rooms and events |

`development` mode shows each client's app, tenant, user ID, IP address and request headers to whoever is logged in, so use a long random password.

Create the hash (after `npm install`; the password is not shown or stored):

```sh
read -rsp 'Admin password: ' p; echo; printf %s "$p" | node -e "console.log(require('bcryptjs').hashSync(require('fs').readFileSync(0,'utf8'), 12))"; unset p
```

In a `.env` file, put the hash in single quotes. In production the deploy workflow writes these settings from the GitHub `production` environment: `ADMIN_UI_ENABLED` and `ADMIN_UI_MODE` are variables, `ADMIN_UI_USERNAME` and `ADMIN_UI_PASSWORD_HASH` are secrets (no quotes there). If `CORS_ORIGINS` is set, it must include the admin app's origin.

## Pushing an image to GCP Artifact Registry

`scripts/push-to-gcp.sh` builds the Docker image and pushes it to Artifact Registry, tagged with the current git SHA. CI runs it on every push to `main`; you can run it by hand the same way. It never runs on the VM: the VM only pulls images.

Requirements: Docker, the gcloud CLI, a clean working tree (no uncommitted or untracked files), and push access to the repository (`roles/artifactregistry.writer`).

```sh
gcloud auth login
scripts/push-to-gcp.sh               # tag = current git SHA
scripts/push-to-gcp.sh --help        # all options
```

The image goes to `northamerica-northeast1-docker.pkg.dev/dev-coffeeconnect-v1/ternsecure-realtime-server-docker/realtime-server:<tag>`, built for `linux/amd64` (the VM's platform) even on an ARM laptop. The script prints the pushed digest. If the tag is already in the registry, it skips the build and prints the existing digest. Deploy by the SHA tag only; never by a moving tag such as `latest`.
