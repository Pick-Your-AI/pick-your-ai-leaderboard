# Non-sensitive infrastructure identifiers for post-apply configuration.
# Database passwords remain solely in encrypted remote state / secret manager
# and are intentionally NOT exposed as plain Terraform outputs.

output "vpc_id" {
  description = "Isolated environment VPC ID."
  value       = digitalocean_vpc.env.id
}

output "droplet_id" {
  description = "Single-instance backend Droplet ID."
  value       = digitalocean_droplet.backend.id
}

output "droplet_ipv4_public" {
  description = "Backend Droplet public IPv4 (point private BACKEND_ORIGIN DNS-only A record here)."
  value       = digitalocean_droplet.backend.ipv4_address
}

output "droplet_ipv6_public" {
  description = "Backend Droplet public IPv6 (point private BACKEND_ORIGIN DNS-only AAAA record here)."
  value       = digitalocean_droplet.backend.ipv6_address
}

output "droplet_ipv4_private" {
  description = "Backend Droplet private VPC IPv4."
  value       = digitalocean_droplet.backend.ipv4_address_private
}

output "postgres_cluster_id" {
  description = "Managed PostgreSQL 17 cluster ID."
  value       = digitalocean_database_cluster.postgres.id
}

output "postgres_private_host" {
  description = "Private VPC Managed PostgreSQL 17 hostname (use with sslmode=verify-full)."
  value       = digitalocean_database_cluster.postgres.private_host
}

output "postgres_port" {
  description = "Managed PostgreSQL 17 TLS port."
  value       = digitalocean_database_cluster.postgres.port
}

output "postgres_database_name" {
  description = "Dedicated application database name."
  value       = digitalocean_database_db.app.name
}

output "postgres_migrator_user" {
  description = "Non-superuser schema-owner/migrator role used strictly during offline VM migrations."
  value       = digitalocean_database_user.migrator.name
}

output "postgres_app_user" {
  description = "Least-privilege non-superuser DML-only runtime database role name."
  value       = digitalocean_database_user.app.name
}
