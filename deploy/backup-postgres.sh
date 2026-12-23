#!/usr/bin/env bash
# Runs ON THE VM as root, daily, from the ternsecure-realtime-backup systemd timer
# that deploy/setup-vm.sh installs. Dumps the chat service's database, checks that
# the dump is readable, and uploads it to Cloud Storage with a short-lived token
# from the VM's service account. The bucket deletes backups after 14 days.
#
#   BACKUP_BUCKET  required: bucket name (terraform output backup_bucket in infra/gcp)
#
# Restore steps: README.md, "Restoring a backup".

set -euo pipefail

BUCKET="${BACKUP_BUCKET:?BACKUP_BUCKET is required}"
DB=ternsecure_realtime
# Overridden only to test this script without GCP.
METADATA="${METADATA_ENDPOINT:-http://metadata.google.internal}"
STORAGE="${STORAGE_ENDPOINT:-https://storage.googleapis.com}"

die() { echo "error: $*" >&2; exit 1; }

container="$(docker ps --quiet \
  --filter label=com.docker.compose.project=ternsecure-ws \
  --filter label=com.docker.compose.service=postgres)"
[[ -n "$container" ]] || die "the Postgres container is not running"

umask 077
dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT

# Custom format: compressed, and pg_restore can read it.
docker exec "$container" pg_dump --username "$DB" --dbname "$DB" --format custom > "$dir/dump" \
  || die "pg_dump failed"
docker exec --interactive "$container" pg_restore --list < "$dir/dump" > /dev/null \
  || die "the dump is not readable"

token_json="$(curl -fsS --max-time 10 -H 'Metadata-Flavor: Google' \
  "$METADATA/computeMetadata/v1/instance/service-accounts/default/token")" \
  || die "no token from the metadata server"
token="$(sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p' <<<"$token_json")"
[[ -n "$token" ]] || die "could not read the access token"

object="postgres/${DB}-$(date -u +%Y%m%dT%H%M%SZ).dump"
# The token goes through a file descriptor, not the command line, where `ps` shows it.
curl -fsS --retry 3 --max-time 1800 --upload-file "$dir/dump" \
  -H @<(printf 'Authorization: Bearer %s\n' "$token") \
  -H 'x-goog-if-generation-match: 0' \
  "$STORAGE/$BUCKET/$object" \
  || die "upload failed: does the bucket exist, may the VM's service account create objects in it, and do the VM's access scopes allow writing to storage?"

echo "uploaded gs://$BUCKET/$object ($(stat -c %s "$dir/dump") bytes)"
