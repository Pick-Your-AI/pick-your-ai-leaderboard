variable "environment" {
  description = "Isolated environment name (staging or production)."
  type        = string

  validation {
    condition     = contains(["staging", "production"], var.environment)
    error_message = "environment must be either \"staging\" or \"production\"."
  }
}

variable "region" {
  description = "DigitalOcean region slug (hosting-topology/v2 selects Frankfurt fra1)."
  type        = string
  default     = "fra1"
}

variable "vpc_ip_range" {
  description = "Dedicated non-overlapping RFC 1918 /20 CIDR for this environment's unpeered VPC."
  type        = string

  validation {
    condition     = can(cidrnetmask(var.vpc_ip_range)) && endswith(var.vpc_ip_range, "/20")
    error_message = "vpc_ip_range must be a valid /20 CIDR block (for example 10.42.0.0/20 or 10.43.0.0/20)."
  }
}

variable "droplet_size" {
  description = "Single-instance backend VM size (hosting-topology/v2 initial allocation: 2 vCPU / 4 GiB / 80 GiB)."
  type        = string
  default     = "s-2vcpu-4gb"
}

variable "droplet_image" {
  description = "Base OS image for the backend VM."
  type        = string
  default     = "ubuntu-24-04-x64"
}

variable "backup_hour" {
  description = "UTC hour (0, 4, 8, 12, 16, or 20) for DigitalOcean daily Droplet image backups."
  type        = number
  default     = 4

  validation {
    condition     = contains([0, 4, 8, 12, 16, 20], var.backup_hour)
    error_message = "backup_hour must be one of DigitalOcean's 4-hour daily backup windows: 0, 4, 8, 12, 16, or 20."
  }
}

variable "postgres_size" {
  description = "Managed PostgreSQL 17 cluster size (hosting-topology/v2 initial allocation: 1 vCPU / 1 GiB / 10 GiB)."
  type        = string
  default     = "db-s-1vcpu-1gb"
}

variable "postgres_version" {
  description = "Managed PostgreSQL major version (pinned to 17 per hosting-topology/v2)."
  type        = string
  default     = "17"

  validation {
    condition     = var.postgres_version == "17"
    error_message = "postgres_version must remain pinned to \"17\" unless a reviewed upgrade ADR changes it."
  }
}

variable "ssh_key_fingerprints" {
  description = "Approved operator SSH key fingerprints registered in the DigitalOcean account."
  type        = list(string)

  validation {
    condition     = length(var.ssh_key_fingerprints) > 0
    error_message = "At least one approved operator SSH key fingerprint is required."
  }
}

variable "admin_ssh_cidrs" {
  description = "Explicit operator CIDR blocks allowed to reach 22/tcp (never 0.0.0.0/0 or ::/0)."
  type        = list(string)

  validation {
    condition = (
      length(var.admin_ssh_cidrs) > 0 &&
      alltrue([for c in var.admin_ssh_cidrs : can(cidrnetmask(c)) && c != "0.0.0.0/0" && c != "::/0"])
    )
    error_message = "admin_ssh_cidrs must be non-empty valid CIDRs and must never contain 0.0.0.0/0 or ::/0."
  }
}

variable "cloudflare_ipv4_cidrs" {
  description = "Current official Cloudflare IPv4 edge CIDRs from https://www.cloudflare.com/ips-v4 (never 0.0.0.0/0)."
  type        = list(string)

  validation {
    condition = (
      length(var.cloudflare_ipv4_cidrs) > 0 &&
      alltrue([for c in var.cloudflare_ipv4_cidrs : can(cidrnetmask(c)) && c != "0.0.0.0/0"])
    )
    error_message = "cloudflare_ipv4_cidrs must be non-empty valid IPv4 CIDRs and must never contain 0.0.0.0/0."
  }
}

variable "cloudflare_ipv6_cidrs" {
  description = "Current official Cloudflare IPv6 edge CIDRs from https://www.cloudflare.com/ips-v6 (never ::/0)."
  type        = list(string)

  validation {
    condition = (
      length(var.cloudflare_ipv6_cidrs) > 0 &&
      alltrue([for c in var.cloudflare_ipv6_cidrs : c != "::/0" && strcontains(c, ":")])
    )
    error_message = "cloudflare_ipv6_cidrs must be non-empty IPv6 CIDRs and must never contain ::/0."
  }
}

variable "maintenance_db_cidrs" {
  description = "Optional temporary operator IPv4 addresses/CIDRs granted Managed PostgreSQL trusted-source access during approved maintenance windows only."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for c in var.maintenance_db_cidrs : can(cidrnetmask(c)) && c != "0.0.0.0/0" && c != "::/0"
    ])
    error_message = "maintenance_db_cidrs must contain valid specific CIDRs and never 0.0.0.0/0 or ::/0."
  }
}
