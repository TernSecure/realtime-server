# GCP access for realtime-server (VGT-141):
#   - Artifact Registry repository policies (immutable tags, cleanup)
#   - Workload Identity Federation: GitHub Actions on main signs in without a key
#   - realtime-ci@: pushes images, nothing else
#   - realtime-vm@: attached to the VM; pulls images, adds database backups, reads
#     the token signing keys, writes logs and metrics, nothing else (VGT-117)
#   - Cloud Storage bucket for the daily Postgres backups (VGT-129)
#   - Secret Manager secret for the token signing keys (VGT-117); Terraform never
#     sees its value

data "google_project" "this" {}

locals {
  apis = [
    "artifactregistry.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "secretmanager.googleapis.com",
    "storage.googleapis.com",
    "sts.googleapis.com",
  ]
}

resource "google_project_service" "apis" {
  for_each = toset(local.apis)

  service            = each.value
  disable_on_destroy = false # other services in the project may use them
}

# ---- Artifact Registry ----

# The repository was created by hand; adopt it instead of creating a new one.
import {
  to = google_artifact_registry_repository.realtime
  id = "projects/${var.project_id}/locations/${var.region}/repositories/${var.repository_id}"
}

resource "google_artifact_registry_repository" "realtime" {
  location      = var.region
  repository_id = var.repository_id
  format        = "DOCKER"
  description   = "realtime-server images, tagged by git SHA. Pushed by CI (realtime-ci@), pulled by the VM."

  docker_config {
    immutable_tags = true # a pushed <sha> can never be replaced
  }

  cleanup_policy_dry_run = var.cleanup_policy_dry_run

  # KEEP wins over DELETE: the newest versions survive whatever their age.
  cleanup_policies {
    id     = "keep-recent"
    action = "KEEP"
    most_recent_versions {
      keep_count = var.keep_recent_versions
    }
  }

  cleanup_policies {
    id     = "delete-older-than-14d"
    action = "DELETE"
    condition {
      tag_state  = "ANY"
      older_than = "1209600s" # 14 days
    }
  }

  lifecycle {
    # Deleting the repository deletes every image, including the one running.
    prevent_destroy = true
  }

  depends_on = [google_project_service.apis]
}

# ---- GitHub Actions -> GCP (Workload Identity Federation) ----

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github-actions"
  display_name              = "GitHub Actions"
  description               = "OIDC tokens from GitHub Actions workflows."

  depends_on = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "realtime_server" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "realtime-server"
  display_name                       = "realtime-server"
  description                        = "${var.github_repository} on ${var.github_ref}"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }

  attribute_mapping = {
    "google.subject"                = "assertion.sub"
    "attribute.repository"          = "assertion.repository"
    "attribute.repository_id"       = "assertion.repository_id"
    "attribute.repository_owner_id" = "assertion.repository_owner_id"
    "attribute.ref"                 = "assertion.ref"
  }

  # Tokens from any other repository, organization or branch are rejected here,
  # before any role is checked.
  attribute_condition = join(" && ", [
    "assertion.repository_id == '${var.github_repository_id}'",
    "assertion.repository_owner_id == '${var.github_repository_owner_id}'",
    "assertion.ref == '${var.github_ref}'",
  ])
}

# ---- CI service account: push only ----

resource "google_service_account" "ci" {
  account_id   = "realtime-ci"
  display_name = "realtime-server CI"
  description  = "GitHub Actions (${var.github_repository}, ${var.github_ref}) pushes images. No keys: sign-in through Workload Identity Federation only."
}

resource "google_service_account_iam_member" "ci_wif" {
  service_account_id = google_service_account.ci.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository_id/${var.github_repository_id}"
}

resource "google_artifact_registry_repository_iam_member" "ci_writer" {
  location   = google_artifact_registry_repository.realtime.location
  repository = google_artifact_registry_repository.realtime.name
  role       = "roles/artifactregistry.writer"
  member     = google_service_account.ci.member
}

# ---- VM service account ----

# Replaces the Compute Engine default account, which is shared by the project and
# often has the Editor role. The VM's cloud-platform scope gives every process and
# container on it all the roles of this account, so keep them few and narrow.
resource "google_service_account" "vm" {
  account_id   = "realtime-vm"
  display_name = "realtime-server VM"
  description  = "Attached to the realtime-server VM. No keys."
}

resource "google_project_iam_member" "vm_observability" {
  for_each = toset(["roles/logging.logWriter", "roles/monitoring.metricWriter"])

  project = var.project_id
  role    = each.value
  member  = google_service_account.vm.member
}

resource "google_artifact_registry_repository_iam_member" "realtime_vm_reader" {
  location   = google_artifact_registry_repository.realtime.location
  repository = google_artifact_registry_repository.realtime.name
  role       = "roles/artifactregistry.reader"
  member     = google_service_account.vm.member
}

# The account the VM used before. It keeps its access until the VM has moved: then
# remove vm_service_account_email from terraform.tfvars and apply again.
resource "google_artifact_registry_repository_iam_member" "vm_reader" {
  count = var.vm_service_account_email == null ? 0 : 1

  location   = google_artifact_registry_repository.realtime.location
  repository = google_artifact_registry_repository.realtime.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${var.vm_service_account_email}"
}

# ---- Postgres backups ----

resource "google_storage_bucket" "backups" {
  name     = coalesce(var.backup_bucket, "${var.project_id}-realtime-backups")
  location = var.region

  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  lifecycle_rule {
    condition {
      age = var.backup_retention_days
    }
    action {
      type = "Delete"
    }
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.apis]
}

# Creator, not admin: this role can add backups but not read, replace or delete them.
resource "google_storage_bucket_iam_member" "realtime_vm_backup_writer" {
  bucket = google_storage_bucket.backups.name
  role   = "roles/storage.objectCreator"
  member = google_service_account.vm.member
}

# The previous VM account, see vm_reader above.
resource "google_storage_bucket_iam_member" "vm_backup_writer" {
  count = var.vm_service_account_email == null ? 0 : 1

  bucket = google_storage_bucket.backups.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:${var.vm_service_account_email}"
}

# ---- Token signing keys ----

# Only the secret, not its value: a GCP admin adds versions with
# scripts/signing-keys.mjs, so the private keys never reach the Terraform state.
resource "google_secret_manager_secret" "signing_keys" {
  secret_id = "realtime-signing-keys"

  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_iam_member" "vm_signing_keys" {
  secret_id = google_secret_manager_secret.signing_keys.id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.vm.member
}
