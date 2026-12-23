# realtime-server

## Database

The service has its own Postgres database, `ternsecure_realtime`. In production it is a container on the VM with no published port. Prisma's schema, migrations and CLI are in `prisma/`.

`docker compose up --build` starts everything locally with the migrations applied. To run the server outside Docker (Node 24 or later):

```sh
npm install && npm install --prefix prisma
docker compose up -d postgres
# .env: DATABASE_URL=postgresql://ternsecure_realtime:local@localhost:5433/ternsecure_realtime
npm --prefix prisma run migrate:dev -- --name <what-changed>   # after editing prisma/schema.prisma
```

`migrate:dev` can reset the database it connects to. Use it only with a local one.

`GET /status` answers 503 when Postgres is down. Presence and chat keep working then, because they use Redis.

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

Then on the VM. **This replaces the current database**; take a backup first if it still works.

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

`development` mode shows each client's API key and session ID to whoever is logged in, so use a long random password.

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
