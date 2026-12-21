#!/usr/bin/env bash
# Build the realtime-server Docker image and push it to GCP Artifact Registry.
#
# Runs in CI (after google-github-actions/auth) and on a developer machine
# (after `gcloud auth login`). Never on the VM: the VM only pulls images.
# The script holds no secrets; credentials come from the gcloud session.
#
# Usage:
#   scripts/push-to-gcp.sh [TAG] [options]
#
# Options (each also settable through the environment variable shown):
#   -t, --tag TAG          image tag              IMAGE_TAG      (default: current git SHA)
#   -p, --project ID       GCP project ID         GCP_PROJECT    (default: dev-coffeeconnect-v1)
#   -r, --region REGION    Artifact Registry      GCP_REGION     (default: northamerica-northeast1)
#                          region
#   -R, --repository NAME  Artifact Registry      AR_REPOSITORY  (default: ternsecure-realtime-server-docker)
#                          Docker repository
#   -i, --image NAME       image name             IMAGE_NAME     (default: realtime-server)
#       --platform PLAT    build platform         BUILD_PLATFORM (default: linux/amd64)
#   -h, --help             show this help
#
# Pushes <region>-docker.pkg.dev/<project>/<repository>/<image>:<tag> and prints
# the pushed digest. If that tag is already in the registry, it skips the build
# and push and prints the existing digest: a tag is never overwritten, and a
# CI re-run of the same commit costs seconds. Refuses to run with uncommitted
# or untracked changes, so every pushed image matches a commit. Under GitHub
# Actions it also writes `image`, `tag` and `digest` to $GITHUB_OUTPUT.

set -euo pipefail

usage() { sed -n '2,/^$/{s/^# \{0,1\}//;p}' "$0"; }
die() { echo "error: $*" >&2; exit 1; }
log() { printf '\n==> %s\n' "$*"; }

TAG="${IMAGE_TAG:-}"
PROJECT="${GCP_PROJECT:-dev-coffeeconnect-v1}"
REGION="${GCP_REGION:-northamerica-northeast1}"
REPOSITORY="${AR_REPOSITORY:-ternsecure-realtime-server-docker}"
IMAGE="${IMAGE_NAME:-realtime-server}"
PLATFORM="${BUILD_PLATFORM:-linux/amd64}"

need_value() { [[ $# -ge 2 && -n "$2" ]] || die "$1 needs a value"; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    -t|--tag)        need_value "$@"; TAG="$2"; shift 2 ;;
    -p|--project)    need_value "$@"; PROJECT="$2"; shift 2 ;;
    -r|--region)     need_value "$@"; REGION="$2"; shift 2 ;;
    -R|--repository) need_value "$@"; REPOSITORY="$2"; shift 2 ;;
    -i|--image)      need_value "$@"; IMAGE="$2"; shift 2 ;;
    --platform)      need_value "$@"; PLATFORM="$2"; shift 2 ;;
    -h|--help)       usage; exit 0 ;;
    -*)              die "unknown option: $1 (see --help)" ;;
    *)
      [[ -z "${positional_tag:-}" ]] || die "unexpected argument: $1"
      positional_tag=1; TAG="$1"; shift ;;
  esac
done

for tool in git docker gcloud; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed or not on PATH"
done

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || die "not inside a git repository"
cd "$ROOT"

[[ -n "$PROJECT" ]] || die "GCP project not set (--project or GCP_PROJECT)"
[[ -n "$REGION" ]]  || die "GCP region not set (--region or GCP_REGION)"

# Every pushed image must be reproducible from a commit.
if [[ -n "$(git status --porcelain)" ]]; then
  git status --short >&2
  die "working tree has uncommitted or untracked changes; commit or stash them first"
fi

SHA="$(git rev-parse HEAD)"
TAG="${TAG:-$SHA}"
[[ "$TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "invalid Docker tag: $TAG"

HOST="${REGION}-docker.pkg.dev"
REPO_PATH="${HOST}/${PROJECT}/${REPOSITORY}/${IMAGE}"
IMAGE_REF="${REPO_PATH}:${TAG}"

# Fail early, before a long build, if gcloud has no usable credentials.
# The token is discarded, never printed.
gcloud auth print-access-token >/dev/null 2>&1 \
  || die "gcloud has no valid credentials (run 'gcloud auth login', or authenticate the CI job)"

# Digest of IMAGE_REF in the registry; empty output and non-zero exit if absent.
registry_digest() {
  gcloud artifacts docker images describe "$IMAGE_REF" \
    --format='value(image_summary.digest)' 2>/dev/null
}

if DIGEST="$(registry_digest)" && [[ -n "$DIGEST" ]]; then
  # Tags are immutable by convention: never rebuild or overwrite one.
  log "Already in the registry, skipping build and push"
else
  log "Configuring Docker credentials for ${HOST}"
  gcloud auth configure-docker "$HOST" --quiet >/dev/null

  log "Building ${IMAGE_REF} (${PLATFORM}, commit ${SHA})"
  docker build \
    --pull \
    --platform "$PLATFORM" \
    --label "org.opencontainers.image.revision=${SHA}" \
    --label "org.opencontainers.image.created=$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --tag "$IMAGE_REF" \
    .

  log "Pushing ${IMAGE_REF}"
  docker push "$IMAGE_REF"

  # Ask the registry, not the local daemon, so the digest is what was stored.
  DIGEST="$(registry_digest || true)"
  [[ -n "$DIGEST" ]] || die "pushed, but could not read the digest of ${IMAGE_REF} from the registry"
  log "Pushed"
fi

echo "image:  ${IMAGE_REF}"
echo "digest: ${REPO_PATH}@${DIGEST}"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "image=${IMAGE_REF}"
    echo "tag=${TAG}"
    echo "digest=${DIGEST}"
  } >> "$GITHUB_OUTPUT"
fi
