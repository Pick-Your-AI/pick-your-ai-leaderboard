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
  description = "Dedicated non-overlapping canonical RFC 1918 /20 CIDR for this environment's unpeered VPC."
  type        = string

  validation {
    condition = (
      can(cidrnetmask(var.vpc_ip_range)) &&
      endswith(var.vpc_ip_range, "/20") &&
      cidrsubnet(var.vpc_ip_range, 0, 0) == var.vpc_ip_range &&
      can(regex("^(10\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.|192\\.168\\.)", var.vpc_ip_range))
    )
    error_message = "vpc_ip_range must be a canonical RFC 1918 /20 network CIDR (for example 10.42.0.0/20 or 10.43.0.0/20)."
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

variable "postgres_storage_size_mib" {
  description = "Optional Managed PostgreSQL storage override in MiB (leave null to use the selected plan's base storage without blocking vertical upgrades)."
  type        = number
  default     = null

  validation {
    condition     = var.postgres_storage_size_mib == null || (var.postgres_storage_size_mib >= 10240 && var.postgres_storage_size_mib % 10240 == 0)
    error_message = "postgres_storage_size_mib must be null or a multiple of 10240 MiB (10 GiB increments)."
  }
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
  description = "Explicit operator IPv4 or IPv6 CIDR blocks allowed to reach 22/tcp (never any /0 wildcard)."
  type        = list(string)

  validation {
    condition = (
      length(var.admin_ssh_cidrs) > 0 &&
      alltrue([for c in var.admin_ssh_cidrs : can(cidrhost(c, 0)) && tonumber(split("/", c)[1]) > 0])
    )
    error_message = "admin_ssh_cidrs must be non-empty valid IPv4/IPv6 CIDRs with prefix length > 0 (never /0)."
  }
}

variable "cloudflare_ipv4_cidrs" {
  description = "Current official Cloudflare IPv4 edge CIDRs from https://www.cloudflare.com/ips-v4 (never /0)."
  type        = list(string)

  validation {
    condition = (
      length(var.cloudflare_ipv4_cidrs) > 0 &&
      alltrue([for c in var.cloudflare_ipv4_cidrs : can(cidrnetmask(c)) && tonumber(split("/", c)[1]) > 0])
    )
    error_message = "cloudflare_ipv4_cidrs must be non-empty valid IPv4 CIDRs with prefix length > 0 (never /0)."
  }
}

variable "cloudflare_ipv6_cidrs" {
  description = "Current official Cloudflare IPv6 edge CIDRs from https://www.cloudflare.com/ips-v6 (never /0)."
  type        = list(string)

  validation {
    condition = (
      length(var.cloudflare_ipv6_cidrs) > 0 &&
      alltrue([
        for c in var.cloudflare_ipv6_cidrs :
        can(cidrhost(c, 0)) && !can(cidrnetmask(c)) && tonumber(split("/", c)[1]) > 0
      ])
    )
    error_message = "cloudflare_ipv6_cidrs must be non-empty valid IPv6 CIDRs with prefix length > 0 (never /0)."
  }
}

variable "maintenance_db_cidrs" {
  description = "Optional temporary operator IPv4 CIDRs granted Managed PostgreSQL trusted-source access during approved maintenance windows only (DigitalOcean DB firewalls accept IPv4 only; never /0)."
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for c in var.maintenance_db_cidrs : can(cidrnetmask(c)) && tonumber(split("/", c)[1]) > 0
    ])
    error_message = "maintenance_db_cidrs must contain valid specific IPv4 CIDRs with prefix length > 0 (never /0)."
  }
}
