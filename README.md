# realtime-server

## Pushing an image to GCP Artifact Registry

`scripts/push-to-gcp.sh` builds the Docker image and pushes it to Artifact Registry, tagged with the current git SHA. CI runs it on every push to `main`; you can run it by hand the same way. It never runs on the VM: the VM only pulls images.

Requirements: Docker, the gcloud CLI, a clean working tree (no uncommitted or untracked files), and push access to the repository (`roles/artifactregistry.writer`).

```sh
gcloud auth login
scripts/push-to-gcp.sh               # tag = current git SHA
scripts/push-to-gcp.sh --help        # all options
```

The image goes to `northamerica-northeast1-docker.pkg.dev/dev-coffeeconnect-v1/ternsecure-realtime-server-docker/realtime-server:<tag>`, built for `linux/amd64` (the VM's platform) even on an ARM laptop. The script prints the pushed digest. If the tag is already in the registry, it skips the build and prints the existing digest. Deploy by the SHA tag only; never by a moving tag such as `latest`.
