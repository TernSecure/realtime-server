# Agent rules for @tern-secure/realtime-server

## What this is

The TernSecure realtime service: a Node.js server with Express and Socket.IO that gives apps presence and chat over WebSockets. Apps connect through the client packages `@tern-secure/realtime` and `@tern-secure/chat` (today in `kayp514/vogat`, under `packages/`). Any change to events, payloads or the auth routes is a contract change for those clients: say so in the PR.

## Stack and layout

TypeScript (CommonJS, strict), Express 4, Socket.IO 4 with the Redis adapter, ioredis, tweetnacl for message encryption. Package manager: npm (`package-lock.json`).

- `src/server.ts`: entry point. Express app, Socket.IO server, CORS list, Redis, connection handlers.
- `src/api/auth/`: the auth routes in use (`POST /api/auth`, `POST /api/auth/keys`).
- `src/routes/`: older routes. Only `status.ts` (`GET /status`, used by the Docker `HEALTHCHECK`) is mounted in `server.ts`.
- `src/socket/handlers/`: Socket.IO event handlers (connection, presence, chat, contact).
- `src/socket/session/`, `src/socket/messages/`: session and message stores (Redis).
- `src/middleware/`: socket auth and the encryption layer.
- `src/types/`: event and payload types shared by the handlers.
- `.github/workflows/ci.yml`: checks every PR (build, shellcheck, Docker build).
- `.github/workflows/deploy.yml`: on push to `main`, pushes the image to Artifact Registry (`scripts/push-to-gcp.sh`), then deploys it to the VM over SSH. Rollback: run it by hand with an earlier `image_tag`.
- `deploy/compose.prod.yml`: the production compose file; the workflow copies it to the VM as `compose.yml` and writes `.env` next to it. Apache on the VM proxies `realtime.ternsecure.com` to `127.0.0.1:3000`. New production services (e.g. Postgres) go in this file.
- `deploy/remote-deploy.sh`: streamed over SSH by `deploy.yml` (never stored on the VM): pull, `compose up`, health check, roll back to the previous tag on failure.
- `deploy/setup-vm.sh`: one-time VM setup (Docker, deploy directory), run by the maintainer on the VM.
- `scripts/push-to-gcp.sh`: builds the image and pushes it to Artifact Registry, tagged with the git SHA.
- `infra/gcp/`: Terraform for GCP access (Artifact Registry policies, Workload Identity Federation for GitHub Actions, CI and VM service accounts). A GCP admin runs `plan` and `apply`; agents only edit the files and run `terraform validate`.

## Run and check

- `npm install`
- `npm run dev`: runs `src/server.ts` with ts-node. Needs `REDIS_URL` in `.env` (local or disposable Redis only). Optional: `PORT` (default 3000), `CORS_ORIGINS` (comma-separated; default is the built-in list in `server.ts`), `SHUTDOWN_TIMEOUT_MS` (default 10000), `API_BASE_URL`.
- `docker compose up --build`: runs the server from the `Dockerfile` against a local Redis on port 3000.
- `npm run build`: compiles to `dist/`. There is no lint and no test suite; CI (`ci.yml`) runs the build, shellcheck on `scripts/` and `deploy/`, and a Docker build. Run `npm run build` before every PR.

## How we work

- The Jira ticket (project VGT) is the spec. One story per branch and per PR.
- Branch names: `feature/VGT-<number>-<short-name>`. Never commit to `main`.
- Use `.github/pull_request_template.md`. List each ticket under Ticket(s) as `[VGT-<number>](https://lifesprintcare.atlassian.net/browse/VGT-<number>)`, and tick every type of change that applies.
- Keep a PR to its story. If you find another problem, note it in the PR for a new ticket instead of fixing it.

## Limits

- Don't change `.github/workflows/`, deployment config, `.env` files or secrets unless the story is about them.
- Don't connect to the production server, its Redis or any production data.
- Never put tokens, keys, `.env` values or user data in code, commits, logs or PR text.
