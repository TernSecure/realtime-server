# Agent rules for @tern-secure/realtime-server

The TernSecure realtime service: presence and chat over Socket.IO. Apps connect through the client packages `@tern-secure/realtime` and `@tern-secure/chat` (today in `kayp514/vogat`, under `packages/`). Any change to events, payloads or the auth routes is a contract change for those clients: say so in the PR.

## Things the code doesn't make obvious

- The auth routes in use are in `src/api/auth/`. `src/routes/` is older code; only `status.ts` is mounted, and the Docker `HEALTHCHECK` depends on it.
- Merging to `main` deploys to production through `.github/workflows/deploy.yml`, except when a merge only touches Markdown, `infra/` or `ci.yml`. Rollback: run that workflow by hand with an earlier `image_tag`.
- `deploy/compose.prod.yml` is copied to the VM as `compose.yml`. New production services (e.g. Postgres) go in this file.
- `deploy/remote-deploy.sh` is streamed over SSH and never stored on the VM. `deploy/setup-vm.sh` is one-time setup that the maintainer runs on the VM.
- Apache on the VM proxies `realtime.ternsecure.com` to `127.0.0.1:3000`. Its site file is `deploy/apache/realtime.ternsecure.com.conf`, which the maintainer installs by hand. It forwards specific paths: an HTTP route outside `/api` needs a proxy rule there, so say so in the PR.
- `infra/gcp/` is Terraform for GCP access. A GCP admin runs `plan` and `apply`; agents only edit the files and run `terraform validate`.

## Run and check

- `npm install`, then `npm run dev`. Needs `REDIS_URL` in `.env` (local or disposable Redis only). Optional: `PORT`, `CORS_ORIGINS` (comma-separated), `SHUTDOWN_TIMEOUT_MS`, `API_BASE_URL`, `ADMIN_UI_*` (see `README.md`).
- `docker compose up --build`: runs the server from the `Dockerfile` against a local Redis on port 3000.
- There is no lint and no test suite. Run `npm run build` once before every PR, and `shellcheck` on any script you changed. CI runs both, plus a Docker build.
- Don't repeat checks that passed or add benchmarks unless asked. For a risky change (auth, encryption, sessions, shutdown, deploy) or a bug that's hard to reproduce, check as much as you need to.
- In the PR, say what you couldn't check.

## How we work

- The Jira ticket (project VGT) is the spec. One story per branch and per PR.
- Branch names: `feature/VGT-<number>-<short-name>`. Never commit to `main`.
- Use `.github/pull_request_template.md`. List each ticket under Ticket(s) as `[VGT-<number>](https://lifesprintcare.atlassian.net/browse/VGT-<number>)`, and tick every type of change that applies.
- Keep a PR to its story. If you find another problem, note it in the PR for a new ticket instead of fixing it.
- No Claude or other AI attribution in commits, PRs or comments.

## Limits

- Don't change `.github/workflows/`, deployment config, `.env` files or secrets unless the story is about them, because they affect production directly.
- Don't connect to the production server, its Redis or any production data.
- Never put tokens, keys, `.env` values or user data in code, commits, logs or PR text.
