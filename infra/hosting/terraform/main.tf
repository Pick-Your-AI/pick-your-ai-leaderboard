# Per-environment DigitalOcean blueprint for Pick Your AI Leaderboard (hosting-topology/v2).
#
# Architectural invariants enforced structurally by this module:
#   1. Isolated unpeered VPC per environment (staging vs. production never share a VPC).
#   2. Exactly ONE Node.js 24 backend Droplet per environment (required by synchronous
#      node:sqlite transactions in apps/controls/src/store.mjs and in-process checkpoint
#      locks in packages/github/src/checkpoints.ts). No autoscaling group or replica count.
#   3. Dedicated Managed PostgreSQL 17 single-node cluster in the private VPC with
#      autoscaling disabled, separate migrator and runtime non-superuser roles, and
#      trusted sources restricted strictly to this Droplet.
#   4. Cloud Firewall restricts inbound 443/tcp strictly to Cloudflare edge IP ranges
#      (paired with TLS + X-Edge-Origin-Secret verification in local nginx), restricts
#      SSH 22/tcp to admin_ssh_cidrs, and keeps 80/tcp and 3001-3003/tcp closed.

locals {
  name_prefix = "leaderboard-${var.environment}"
  common_tags = [
    "pickyour-leaderboard",
    "env:${var.environment}",
    "managed-by:terraform",
  ]
}

resource "digitalocean_vpc" "env" {
  name        = "${local.name_prefix}-vpc"
  region      = var.region
  ip_range    = var.vpc_ip_range
  description = "Isolated unpeered VPC for Pick Your AI Leaderboard (${var.environment})"
}

# Single-instance backend VM (no horizontal scaling; daily system-image backups enabled;
# prevent_destroy guards local SQLite controls DB and checkpoint-authority tombstones)
resource "digitalocean_droplet" "backend" {
  name          = "${local.name_prefix}-backend"
  region        = var.region
  size          = var.droplet_size
  image         = var.droplet_image
  vpc_uuid      = digitalocean_vpc.env.id
  ssh_keys      = var.ssh_key_fingerprints
  ipv6          = true
  monitoring    = true
  droplet_agent = true
  backups       = true

  backup_policy {
    plan = "daily"
    hour = var.backup_hour
  }

  lifecycle {
    prevent_destroy = true
  }

  tags = concat(local.common_tags, ["role:backend"])
}

# Dedicated Managed PostgreSQL 17 cluster (no standby/read-only nodes, no storage autoscaling;
# prevent_destroy guards the cluster and its 7-day provider backups, which are deleted if destroyed)
resource "digitalocean_database_cluster" "postgres" {
  name                 = "${local.name_prefix}-pg17"
  engine               = "pg"
  version              = var.postgres_version
  size                 = var.postgres_size
  region               = var.region
  node_count           = 1
  storage_size_mib     = var.postgres_storage_size_mib
  private_network_uuid = digitalocean_vpc.env.id

  lifecycle {
    prevent_destroy = true
  }

  tags = concat(local.common_tags, ["role:postgres"])
}

resource "digitalocean_database_db" "app" {
  cluster_id = digitalocean_database_cluster.postgres.id
  name       = "leaderboard_${var.environment}"
}

# Dedicated non-superuser schema-owner/migrator role used strictly during offline VM migrations
resource "digitalocean_database_user" "migrator" {
  cluster_id = digitalocean_database_cluster.postgres.id
  name       = "leaderboard_migrator_${var.environment}"
}

# Dedicated non-superuser DML-only runtime role; tighten grants via SQL after apply (see README.md)
resource "digitalocean_database_user" "app" {
  cluster_id = digitalocean_database_cluster.postgres.id
  name       = "leaderboard_app_${var.environment}"
}

# Managed PostgreSQL trusted sources: strictly this environment's Droplet (+ optional maintenance IPv4 CIDRs)
resource "digitalocean_database_firewall" "postgres" {
  cluster_id = digitalocean_database_cluster.postgres.id

  rule {
    type  = "droplet"
    value = digitalocean_droplet.backend.id
  }

  dynamic "rule" {
    for_each = toset(var.maintenance_db_cidrs)
    content {
      type  = "ip_addr"
      value = rule.value
    }
  }
}

# Cloud Firewall protecting the backend Droplet:
#   - Inbound 443/tcp ONLY from Cloudflare edge IPv4/IPv6 ranges
#   - Inbound 22/tcp ONLY from explicit admin_ssh_cidrs
#   - Port 80/tcp and Node loopback ports (3001-3003) are NOT open inbound
resource "digitalocean_firewall" "backend" {
  name        = "${local.name_prefix}-backend-fw"
  droplet_ids = [digitalocean_droplet.backend.id]

  inbound_rule {
    protocol         = "tcp"
    port_range       = "443"
    source_addresses = concat(var.cloudflare_ipv4_cidrs, var.cloudflare_ipv6_cidrs)
  }

  inbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    source_addresses = var.admin_ssh_cidrs
  }

  # Outbound HTTPS for GitHub API collection, OAuth token exchange, and HTTPS OS/Node package updates
  outbound_rule {
    protocol              = "tcp"
    port_range            = "443"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  # Outbound HTTP for DigitalOcean metadata (169.254.169.254) and default GPG-signed Ubuntu apt mirrors;
  # operators may narrow this to ["169.254.169.254/32"] after switching ubuntu.sources to HTTPS.
  outbound_rule {
    protocol              = "tcp"
    port_range            = "80"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  # Droplet egress to the database port inside this environment's VPC. Cloud Firewalls do not
  # apply to managed databases: digitalocean_database_firewall is what restricts who can connect.
  outbound_rule {
    protocol              = "tcp"
    port_range            = "25060"
    destination_addresses = [var.vpc_ip_range]
  }

  # Outbound DNS, NTP, and ICMP (required for IPv4/IPv6 Path MTU Discovery)
  outbound_rule {
    protocol              = "udp"
    port_range            = "53"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "tcp"
    port_range            = "53"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "udp"
    port_range            = "123"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }

  outbound_rule {
    protocol              = "icmp"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}
