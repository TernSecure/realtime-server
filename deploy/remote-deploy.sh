#!/usr/bin/env bash
# Runs ON THE VM, streamed over SSH by .github/workflows/deploy.yml:
#   ssh vm 'bash -s -- <deploy dir> <image tag>' < deploy/remote-deploy.sh
# It is never stored on the VM. The workflow has already copied compose.yml
# and written .env (mode 600) into <deploy dir>.
#
# Steps: check Docker -> pull the image (Artifact Registry: short-lived token
# from the VM's service account, nothing written to disk) -> start Postgres ->
# run the migrations with the new image -> compose up -> wait for /status -> on
# failure start the previous tag again and exit 1. If Postgres or a migration
# fails, it stops there and the running server is not touched.
# The fallback changes the image, never the schema: migrations must keep working
# with the previous release.
# On success, record the tag and prune old images of this service.
#
# Never touches systemd: the cutover from the old ternsecure-ws service is manual.

set -euo pipefail

DEPLOY_DIR="${1:?usage: remote-deploy.sh <deploy dir> <image tag>}"
TAG="${2:?usage: remote-deploy.sh <deploy dir> <image tag>}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-60}"
MIN_FREE_MB="${MIN_FREE_MB:-2048}"

die() { echo "error: $*" >&2; exit 1; }
log() { printf '\n==> %s\n' "$*"; }

[[ "$TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "invalid image tag: $TAG"

command -v docker >/dev/null 2>&1 \
  || die "docker is not installed; run deploy/setup-vm.sh on the VM once"
docker compose version >/dev/null 2>&1 \
  || die "the docker compose plugin is missing; run deploy/setup-vm.sh on the VM once"
docker info >/dev/null 2>&1 \
  || die "cannot talk to the Docker daemon as $(id -un); is it running, and is $(id -un) in the docker group?"

cd "$DEPLOY_DIR" || die "deploy directory $DEPLOY_DIR does not exist; run deploy/setup-vm.sh once"
[[ -f compose.yml ]] || die "$DEPLOY_DIR/compose.yml is missing"
[[ -f .env ]] || die "$DEPLOY_DIR/.env is missing"
[[ "$(stat -c %a .env)" == "600" ]] || die "$DEPLOY_DIR/.env must be mode 600"

compose() { IMAGE_TAG="$1" docker compose --file compose.yml "${@:2}"; }

IMAGE="$(compose "$TAG" config --images | grep -F ":${TAG}" | head -n1 || true)"
[[ -n "$IMAGE" ]] || die "could not read the image from compose.yml"
REGISTRY="${IMAGE%%/*}"
PREVIOUS="$(cat .deployed-tag 2>/dev/null || true)"

log "Deploying ${IMAGE} (previous: ${PREVIOUS:-none})"

# Throwaway Docker config: the registry token never lands in ~/.docker.
DOCKER_CONFIG="$(mktemp -d)"
export DOCKER_CONFIG
trap 'rm -rf "$DOCKER_CONFIG"' EXIT

if [[ "$REGISTRY" == *-docker.pkg.dev ]]; then
  log "Signing in to ${REGISTRY} as the VM's service account"
  token_json="$(curl -fsS -H 'Metadata-Flavor: Google' \
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token')" \
    || die "no token from the metadata server (is a service account attached to the VM?)"
  token="$(sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p' <<<"$token_json")"
  [[ -n "$token" ]] || die "could not read the access token from the metadata server"
  docker login --username oauth2accesstoken --password-stdin "https://${REGISTRY}" <<<"$token" >/dev/null \
    || die "registry login failed"
  unset token token_json
fi

# A full disk would also break the other databases on this VM. Skipped when the
# image is already here, so that a rollback is never blocked.
if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  docker_root="$(docker info --format '{{.DockerRootDir}}')"
  free_mb="$(df --output=avail -BM "$docker_root" 2>/dev/null | tail -n1 | tr -dc '0-9' || true)"
  if [[ -z "$free_mb" ]]; then
    echo "warning: could not read the free disk space of $docker_root" >&2
  elif ((free_mb < MIN_FREE_MB)); then
    die "only ${free_mb} MB free on the disk with $docker_root, need ${MIN_FREE_MB}; the running server was not touched"
  fi
fi

log "Pulling"
compose "$TAG" pull --quiet server \
  || die "pull failed: does ${IMAGE} exist, and may the VM's service account read it (artifactregistry.reader, VM scopes cloud-platform or devstorage.read_only)?"

health_url() {
  local port
  port="$(sed -n 's/^HOST_PORT=//p' .env | tail -n1)"
  echo "http://127.0.0.1:${port:-3000}/status"
}

wait_healthy() {
  local url deadline
  url="$(health_url)"
  deadline=$((SECONDS + HEALTH_TIMEOUT))
  until curl -fsS --max-time 3 "$url" >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then return 1; fi
    sleep 2
  done
}

# Before the server is touched. This script arrives on stdin, so commands that
# read stdin get /dev/null.
log "Starting Postgres"
if ! compose "$TAG" up --detach --wait --wait-timeout 120 postgres </dev/null; then
  compose "$TAG" logs --no-color --tail 50 postgres >&2 || true
  die "Postgres is not healthy; the running server was not touched"
fi

if docker run --rm --entrypoint test "$IMAGE" -d /app/prisma/migrations </dev/null; then
  log "Running migrations"
  compose "$TAG" run --rm --no-deps -T --workdir /app/prisma server \
    node_modules/.bin/prisma migrate deploy </dev/null \
    || die "the migration failed; the running server was not touched. See \"A migration failed\" in the README"
else
  log "No migrations in this image (older than VGT-129)"
fi

log "Starting"
if compose "$TAG" up --detach --remove-orphans && wait_healthy; then
  echo "$TAG" > .deployed-tag
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) $TAG" >> .deploy-history
  log "Healthy: $(health_url) answers"

  # Remove unused images of this service older than a week; the registry keeps
  # the last 20 for rollbacks.
  docker image prune --all --force \
    --filter "label=org.opencontainers.image.revision" \
    --filter "until=168h" >/dev/null || true
  exit 0
fi

echo "error: ${IMAGE} did not become healthy within ${HEALTH_TIMEOUT}s. Last logs:" >&2
compose "$TAG" logs --no-color --tail 50 server >&2 || true

if [[ -n "$PREVIOUS" && "$PREVIOUS" != "$TAG" ]]; then
  log "Rolling back to ${PREVIOUS}"
  if compose "$PREVIOUS" up --detach --remove-orphans && wait_healthy; then
    echo "rolled back to ${PREVIOUS}; it is healthy" >&2
  else
    echo "error: rollback to ${PREVIOUS} is not healthy either; production needs attention" >&2
  fi
else
  # First deploy: stop the failed container so port 3000 is free again.
  echo "no previous container deploy to roll back to (first deploy?); stopping the failed container." >&2
  compose "$TAG" down --remove-orphans >&2 || true
  echo "To go back to the old service: sudo systemctl start ternsecure-ws" >&2
fi
exit 1
