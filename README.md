# realtime-server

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
