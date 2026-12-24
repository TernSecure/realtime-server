# Set these as GitHub repository variables (not secrets) after apply:
#   gh variable set GCP_WIF_PROVIDER       -R TernSecure/realtime-server -b "$(terraform output -raw github_wif_provider)"
#   gh variable set GCP_CI_SERVICE_ACCOUNT -R TernSecure/realtime-server -b "$(terraform output -raw ci_service_account)"

output "github_wif_provider" {
  description = "GitHub variable GCP_WIF_PROVIDER (workload_identity_provider in google-github-actions/auth)."
  value       = google_iam_workload_identity_pool_provider.realtime_server.name
}

output "ci_service_account" {
  description = "GitHub variable GCP_CI_SERVICE_ACCOUNT (service_account in google-github-actions/auth)."
  value       = google_service_account.ci.email
}

output "image_path" {
  description = "Where scripts/push-to-gcp.sh pushes."
  value       = "${var.region}-docker.pkg.dev/${var.project_id}/${var.repository_id}/realtime-server"
}

output "project_number" {
  value = data.google_project.this.number
}

output "backup_bucket" {
  description = "Bucket for the Postgres backups (third argument of deploy/setup-vm.sh if it is not the default)."
  value       = google_storage_bucket.backups.name
}

output "vm_service_account" {
  description = "Service account to attach to the VM, with the cloud-platform scope."
  value       = google_service_account.vm.email
}
