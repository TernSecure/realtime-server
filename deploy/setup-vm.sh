#!/usr/bin/env bash
# One-time setup of the realtime-server VM for container deploys. Run it ON
# THE VM as root; it is idempotent, so running it again is safe.
#
#   sudo bash setup-vm.sh <deploy user> [deploy dir]
#
#   deploy user  the SSH user the workflow logs in as (GitHub secret SERVER_USER)
#   deploy dir   where compose.yml and .env live (default /opt/ternsecure-ws,
#                must match the GitHub variable DEPLOY_DIR if you change it)
#
# It installs Docker Engine and the compose plugin from Docker's apt repository
# (Debian or Ubuntu), enables Docker at boot, lets the deploy user run docker,
# creates the deploy directory, and checks that the VM can pull from
# Artifact Registry. It does not touch the running ternsecure-ws service,
# Apache or the firewall.

set -euo pipefail

DEPLOY_USER="${1:?usage: sudo bash setup-vm.sh <deploy user> [deploy dir]}"
DEPLOY_DIR="${2:-/opt/ternsecure-ws}"

die() { echo "error: $*" >&2; exit 1; }
log() { printf '\n==> %s\n' "$*"; }
warn() { echo "warning: $*" >&2; }

[[ $EUID -eq 0 ]] || die "run as root (sudo)"
id "$DEPLOY_USER" >/dev/null 2>&1 || die "user $DEPLOY_USER does not exist"

# shellcheck source=/dev/null
. /etc/os-release
case "${ID:-}" in
  debian|ubuntu) ;;
  *) die "unsupported OS '${ID:-unknown}': this script handles Debian and Ubuntu" ;;
esac

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  log "Docker and the compose plugin are already installed"
else
  log "Installing Docker Engine and the compose plugin (${ID} ${VERSION_CODENAME})"
  apt-get update -q
  apt-get install -y -q ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -q
  apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi

log "Enabling Docker at boot"
systemctl enable --now docker.service containerd.service

# Membership of the docker group is root-equivalent on this VM: it is what lets
# the workflow deploy without sudo. Only the deploy user gets it.
log "Adding ${DEPLOY_USER} to the docker group"
usermod -aG docker "$DEPLOY_USER"

log "Creating ${DEPLOY_DIR}"
install -d -m 0750 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "$DEPLOY_DIR"

log "Checking the VM's service account and scopes"
md='http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default'
if email="$(curl -fsS -H 'Metadata-Flavor: Google' "$md/email" 2>/dev/null)"; then
  echo "service account: $email"
  scopes="$(curl -fsS -H 'Metadata-Flavor: Google' "$md/scopes")"
  if grep -qE 'auth/(cloud-platform|devstorage\.read_only|devstorage\.read_write|devstorage\.full_control)$' <<<"$scopes"; then
    echo "scopes: allow pulling from Artifact Registry"
  else
    warn "the VM's access scopes do not allow pulling from Artifact Registry."
    warn "Stop the VM and set scopes to cloud-platform (or add devstorage.read_only)."
  fi
else
  warn "no service account attached to this VM: it cannot pull from Artifact Registry"
fi

if ss -ltnH 'sport = :3000' | grep -q .; then
  echo
  echo "Port 3000 is in use (the old ternsecure-ws service, most likely)."
  echo "Stop it right before approving the first container deploy:"
  echo "  sudo systemctl stop ternsecure-ws"
fi

log "Done. ${DEPLOY_USER} must log in again (new SSH session) for the docker group to apply."
