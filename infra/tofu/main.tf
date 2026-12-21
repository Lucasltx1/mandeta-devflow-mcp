terraform {
  required_version = ">= 1.10.0, < 2.0.0"

  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "= 1.51.0"
    }
  }

  backend "s3" {}
}

locals {
  use_hcloud = var.vps_provider == "hcloud"
}

resource "hcloud_firewall" "orchestrator" {
  count = local.use_hcloud ? 1 : 0
  name  = var.name

  rule {
    direction  = "in"
    protocol   = "tcp"
    port       = tostring(var.orchestrator_port)
    source_ips = var.allowed_cidrs
  }
}

resource "hcloud_server" "orchestrator" {
  count        = local.use_hcloud ? 1 : 0
  name         = var.name
  image        = "ubuntu-24.04"
  server_type  = var.server_type
  location     = var.location
  firewall_ids = [hcloud_firewall.orchestrator[0].id]
  ssh_keys     = var.ssh_key_ids
}

resource "hcloud_volume" "postgres" {
  count    = local.use_hcloud ? 1 : 0
  name     = "${var.name}-postgres"
  location = var.location
  size     = var.volume_size_gib
  format   = "ext4"

  lifecycle {
    prevent_destroy = true
  }
}

resource "hcloud_volume_attachment" "postgres" {
  count     = local.use_hcloud ? 1 : 0
  volume_id = hcloud_volume.postgres[0].id
  server_id = hcloud_server.orchestrator[0].id
  automount = false
}
