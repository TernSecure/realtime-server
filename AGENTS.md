# Agent rules for @tern-secure/realtime-server

The TernSecure realtime service: presence and chat over Socket.IO. Apps connect through the client packages `@tern-secure/realtime` and `@tern-secure/chat` (today in `kayp514/vogat`, under `packages/`). Any change to events, payloads or the auth routes is a contract change for those clients: say so in the PR.

## Things the code doesn't make obvious

- Clients sign in with a token from `POST /v1/tokens` (`src/api/tokens.ts`, contract in `README.md`). The Docker `HEALTHCHECK` depends on `src/routes/status.ts`.
- Every Redis key and room must start with `scopeOf(...)` (`src/scope.ts`): it keeps apps and tenants apart.
- The chat contract is `docs/chat-api.md`: change it in the same PR as the code. To send a chat event, use `src/chat/delivery.ts`: `io.to(...)` and sockets of other servers send it unencrypted.
- Chat history is in Postgres (`src/chat/chatStore.ts`). Every query there must filter by app and tenant; no tenant is an empty string, not null (see `ChatRoom.tenantId` in the schema).
- The signing keys are in Secret Manager. Never print them or put them in a file.
- Wrap every `socket.on` handler in `safeHandler` (`src/socket/safeHandler.ts`): an uncaught error in one stops the server for every app.
- Merging to `main` deploys to production through `.github/workflows/deploy.yml`, except when a merge only touches Markdown, `infra/` or `ci.yml`. Rollback: run that workflow by hand with an earlier `image_tag`.
- `deploy/compose.prod.yml` is copied to the VM as `compose.yml`. New production services go in this file.
- `deploy/remote-deploy.sh` is streamed over SSH and never stored on the VM. `deploy/setup-vm.sh` is one-time setup that the maintainer runs on the VM.
- Apache on the VM proxies `realtime.ternsecure.com` to `127.0.0.1:3000`. Its site file is `deploy/apache/realtime.ternsecure.com.conf`, which the maintainer installs by hand. It forwards specific paths: an HTTP route outside `/v1` needs a proxy rule there, so say so in the PR.
- Postgres holds only this service's data (`ternsecure_realtime`). The `vogat` database on the same VM is separate: never point `DATABASE_URL` at it.
- The Prisma CLI, schema and migrations are their own package in `prisma/`, so the CLI stays out of the server's production dependencies. A deploy runs the migrations before it switches the server, and a rollback does not undo them: add first, remove in a later release.
- `deploy/backup-postgres.sh` is installed on the VM by `deploy/setup-vm.sh`; a change to it needs that script run again.
- `infra/gcp/` is Terraform for GCP access. A GCP admin runs `plan` and `apply`; agents only edit the files and run `terraform validate`.

## Run and check

- Node 24 or later. `npm install && npm install --prefix prisma`, then `npm run dev`. Needs `REDIS_URL`, `DATABASE_URL` (local or disposable only) and `SIGNING_KEYS=generate` in `.env`. Optional: `PORT`, `TOKENS_PER_MINUTE`, `CONNECTIONS_PER_MINUTE`, `API_REQUESTS_PER_MINUTE`, `CHAT_REQUESTS_PER_MINUTE`, `CORS_ORIGINS` (comma-separated), `SHUTDOWN_TIMEOUT_MS`, `ADMIN_UI_*` (see `README.md`).
- `docker compose up --build`: runs the server from the `Dockerfile` on port 3000 with a local Redis and Postgres, migrations applied.
- There is no lint and no test suite. Run `npm run build` once before every PR, and `shellcheck` on any script you changed. CI runs both, plus a Docker build.
- Don't repeat checks that passed or add benchmarks unless asked. For a risky change (auth, encryption, sessions, shutdown, deploy) or a bug that's hard to reproduce, check as much as you need to.
- In the PR, say what you couldn't check.

## How we work

- The Jira ticket (project VGT) is the spec. One story per branch and per PR.
- Branch from an up-to-date `main`: `feature/VGT-<number>-<short-name>`, `fix/` for a bug, or `chore/` for docs, tooling and cleanup. Never commit to `main`.
- Commit messages and PR titles: `[VGT-<number>]: what changed`.
- Use `.github/pull_request_template.md`. List each ticket under Ticket(s) as `[VGT-<number>](https://lifesprintcare.atlassian.net/browse/VGT-<number>)`, and tick every type of change that applies.
- Keep a PR to its story. If you find another problem, note it in the PR for a new ticket instead of fixing it.
- No Claude or other AI attribution in commits, PRs or comments.

## Limits

- Don't change `.github/workflows/`, deployment config, `.env` files or secrets unless the story is about them, because they affect production directly.
- Don't connect to the production server, its Redis or any production data.
- Never put tokens, keys, `.env` values or user data in code, commits, logs or PR text.
