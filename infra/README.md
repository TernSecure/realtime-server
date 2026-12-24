# infra

Terraform for the GCP side of realtime-server ([VGT-141](https://lifesprintcare.atlassian.net/browse/VGT-141)). Design: [infrastructure spike](https://lifesprintcare.atlassian.net/wiki/spaces/ICII/pages/21266435).

## What `gcp/` manages

| Resource | Purpose |
|---|---|
| Artifact Registry `ternsecure-realtime-server-docker` (imported, created by hand) | Immutable tags; cleanup keeps the newest 20 versions and deletes the rest after 14 days. Cannot be destroyed from Terraform. |
| Workload Identity pool `github-actions`, provider `realtime-server` | GitHub Actions gets a short-lived GCP token. Only `TernSecure/realtime-server` (by numeric ID) on `refs/heads/main` is accepted. |
| Service account `realtime-ci@` | Pushes images: `artifactregistry.writer` on this repository only. No keys. |
| Service account `realtime-vm@` | Attached to the VM. Pulls images, adds backups, reads the signing keys (each on that one resource only), and writes logs and metrics. No keys. |
| Secret Manager secret `realtime-signing-keys` | The keys that sign client tokens. Terraform creates the secret, never its value. Cannot be destroyed from Terraform. |
| Cloud Storage bucket `dev-coffeeconnect-v1-realtime-backups` | Daily Postgres backups, deleted after 14 days. Not public. Cannot be destroyed from Terraform. |
| APIs | Artifact Registry, IAM, IAM Credentials, STS, Cloud Storage, Secret Manager. |

Not managed here: the VM itself, its firewall rules, Redis.

## Requirements

- Terraform 1.11 or later.
- A GCP admin on `dev-coffeeconnect-v1`, signed in with `gcloud auth application-default login`. Owner works; least privilege is Artifact Registry Admin, Workload Identity Pool Admin, Service Account Admin, Service Usage Admin, Storage Admin (state and backup buckets), Secret Manager Admin and Project IAM Admin.

## First time only: state bucket

Terraform keeps its state in GCS (shared, versioned, locked). Create the bucket once:

```bash
gcloud storage buckets create gs://dev-coffeeconnect-v1-tfstate \
  --project=dev-coffeeconnect-v1 --location=northamerica-northeast1 \
  --uniform-bucket-level-access --public-access-prevention
gcloud storage buckets update gs://dev-coffeeconnect-v1-tfstate --versioning
```

## Usage

```bash
cd infra/gcp
cp example.tfvars terraform.tfvars   # every value is optional
terraform init
terraform plan    # read it: see "Reading the first plan"
terraform apply
terraform plan    # should show no changes

gh variable set GCP_WIF_PROVIDER       -R TernSecure/realtime-server -b "$(terraform output -raw github_wif_provider)"
gh variable set GCP_CI_SERVICE_ACCOUNT -R TernSecure/realtime-server -b "$(terraform output -raw ci_service_account)"
```

### Reading the first plan

- The repository shows as **import** plus **update in place** (description, immutable tags, cleanup policies). It must never show **destroy** or **replace**; if it does, stop. `prevent_destroy` makes apply fail in that case anyway.
- Everything else shows as **create**.

### Cleanup policies

They start in dry-run (`cleanup_policy_dry_run = true`): Artifact Registry only logs what it would delete. After a few days, check Logs Explorer for the repository's cleanup entries, then set `cleanup_policy_dry_run = false` in `terraform.tfvars` and apply.

## Moving the VM to its own service account

Once, after the apply that creates `realtime-vm@` (VGT-117). The VM must be stopped, so the service is down for a few minutes; its IP must be reserved. First check what else on the VM uses Google Cloud: it loses the old account's access.

```bash
gcloud compute instances describe <vm> --zone <zone> --format='yaml(serviceAccounts)'   # note it, for going back
gcloud compute instances stop <vm> --zone <zone>
gcloud compute instances set-service-account <vm> --zone <zone> \
  --service-account="$(terraform output -raw vm_service_account)" --scopes=cloud-platform
gcloud compute instances start <vm> --zone <zone>
```

Then check `https://realtime.ternsecure.com/status`, and on the VM run a backup (see the main README). When both work, remove `vm_service_account_email` from `terraform.tfvars`, `plan` (it should only destroy the old account's two grants) and `apply`.

To go back, stop the VM and run `set-service-account` with the old account and scopes.

## Checking it works

- A workflow on `main` using `google-github-actions/auth` with the two variables can run `scripts/push-to-gcp.sh`. The same workflow on another branch fails at sign-in.
- On the VM: `gcloud auth configure-docker northamerica-northeast1-docker.pkg.dev`, then `docker pull` of a pushed image works with no stored credential. The VM's access scopes must allow it (`cloud-platform`, or at least `devstorage.read_only`).
- `gcloud iam service-accounts keys list --iam-account=$(terraform output -raw ci_service_account) --managed-by=user` is empty.
