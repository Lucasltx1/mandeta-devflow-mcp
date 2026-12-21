variable "vps_provider" {
  type        = string
  description = "VPS adapter selected by the operator."

  validation {
    condition     = var.vps_provider == "hcloud"
    error_message = "The available VPS adapter is hcloud."
  }
}

variable "name" {
  type        = string
  description = "Base name of the infrastructure resources."
}

variable "location" {
  type        = string
  description = "Provider location shared by the server and its volume."
}

variable "server_type" {
  type        = string
  description = "VPS size identifier."
}

variable "ssh_key_ids" {
  type        = list(string)
  description = "Existing public SSH key IDs for host access over a private management channel."
}

variable "allowed_cidrs" {
  type        = set(string)
  description = "Source networks permitted to reach the orchestrator port."

  validation {
    condition = length(var.allowed_cidrs) > 0 && alltrue([
      for cidr in var.allowed_cidrs : can(cidrhost(cidr, 0)) && !endswith(cidr, "/0")
    ])
    error_message = "Supply at least one valid restricted CIDR. Default routes are forbidden."
  }
}

variable "orchestrator_port" {
  type    = number
  default = 8000

  validation {
    condition     = floor(var.orchestrator_port) == var.orchestrator_port && var.orchestrator_port >= 1024 && var.orchestrator_port <= 65535
    error_message = "The orchestrator port must be an integer between 1024 and 65535."
  }
}

variable "volume_size_gib" {
  type    = number
  default = 20

  validation {
    condition     = floor(var.volume_size_gib) == var.volume_size_gib && var.volume_size_gib >= 10
    error_message = "The persistent volume must be at least 10 GiB."
  }
}
