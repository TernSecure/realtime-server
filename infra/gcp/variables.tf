variable "project_id" {
  type        = string
  description = "GCP project that holds the registry and the VM."
  default     = "dev-coffeeconnect-v1"
}

variable "region" {
  type        = string
  description = "Artifact Registry region."
  default     = "northamerica-northeast1"
}

variable "repository_id" {
  type        = string
  description = "Artifact Registry Docker repository (already created by hand, imported in main.tf)."
  default     = "ternsecure-realtime-server-docker"
}

# Numeric IDs, not names: a deleted repo or org name can be re-registered by
# someone else, an ID cannot. `gh api repos/TernSecure/realtime-server` shows both.
variable "github_repository" {
  type        = string
  description = "owner/name, for labels and the attribute mapping only."
  default     = "TernSecure/realtime-server"
}

variable "github_repository_id" {
  type        = string
  description = "Numeric ID of the GitHub repository allowed to push."
  default     = "936306754"
}

variable "github_repository_owner_id" {
  type        = string
  description = "Numeric ID of the GitHub organization that owns the repository."
  default     = "189080192"
}

variable "github_ref" {
  type        = string
  description = "Only workflows running on this ref may push."
  default     = "refs/heads/main"
}

variable "vm_service_account_email" {
  type        = string
  description = "Service account the VM used before realtime-vm@. It keeps image and backup access until the VM has moved; then unset this."
  default     = null
}

variable "cleanup_policy_dry_run" {
  type        = bool
  description = "true: cleanup policies only log what they would delete. Set false once the logs look right."
  default     = true
}

variable "keep_recent_versions" {
  type        = number
  description = "Image versions always kept, newest first. This is the rollback window."
  default     = 20
}

variable "backup_bucket" {
  type        = string
  description = "Bucket for the daily Postgres backups. Default: <project_id>-realtime-backups, which deploy/setup-vm.sh also uses."
  default     = null
}

variable "backup_retention_days" {
  type        = number
  description = "Backups are deleted after this many days."
  default     = 14
}
