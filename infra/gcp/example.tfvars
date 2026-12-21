# Copy to terraform.tfvars (git-ignored) and fill in. Terraform loads it automatically.
# Nothing here is a secret; every other variable has a default in variables.tf.

# Service account attached to the VM that runs realtime-server (not a dev VM
# in the same VPC). Find it with:
#   gcloud compute instances describe <realtime-server-vm> --zone <zone> \
#     --format='value(serviceAccounts[0].email)'
vm_service_account_email = "000000000000-compute@developer.gserviceaccount.com"

# Cleanup policies start in dry-run. Set false once the Artifact Registry
# logs show they would only delete what you expect.
# cleanup_policy_dry_run = false
