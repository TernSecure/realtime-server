terraform {
  required_version = ">= 1.11"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.0"
    }
  }

  # Shared state with locking. The bucket is created once by hand (see README):
  # Terraform cannot keep its own state in a bucket it manages.
  backend "gcs" {
    bucket = "dev-coffeeconnect-v1-tfstate"
    prefix = "realtime-server/gcp"
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
