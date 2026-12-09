# OpenTofu / Terraform provider requirements for one isolated leaderboard backend environment.
# Maintain SEPARATE encrypted remote state backends for staging and production
# (e.g., distinct state keys/buckets); NEVER share state between environments and
# NEVER commit *.tfstate or populated *.tfvars files to git.

terraform {
  required_version = ">= 1.6.0"

  required_providers {
    digitalocean = {
      source  = "digitalocean/digitalocean"
      version = "~> 2.40"
    }
  }
}

# Authenticate at plan/apply time via the DIGITALOCEAN_TOKEN environment variable
# supplied by the approved operator's secret manager (never hardcode tokens here).
provider "digitalocean" {}
