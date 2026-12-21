output "server_ipv4" {
  description = "Public IPv4 address of the VPS."
  value       = hcloud_server.orchestrator[0].ipv4_address
}

output "postgres_volume_device" {
  description = "Stable block device path used to mount PostgreSQL storage."
  value       = hcloud_volume.postgres[0].linux_device
}
