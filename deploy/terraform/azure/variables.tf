variable "subscription_id" {
  description = "Azure subscription ID."
  type        = string
}

variable "location" {
  description = "Azure region."
  type        = string
  default     = "eastus2"
}

variable "name" {
  description = "Name prefix for every resource."
  type        = string
  default     = "launchpad"
}

variable "hostname" {
  description = "Portal DNS name, for example launchpad.example.com."
  type        = string
}

variable "dns_zone" {
  description = "Azure DNS zone that holds hostname, as name and resource group. Leave name empty to create the record yourself from the load_balancer_ip output."
  type = object({
    name                = string
    resource_group_name = string
  })
  default = {
    name                = ""
    resource_group_name = ""
  }
}

variable "acme_email" {
  description = "Email for Let's Encrypt. Empty means you provide the launchpad-tls Secret yourself."
  type        = string
}

variable "admin_email" {
  description = "Email of the built-in local admin (MFA enforced). Empty for OIDC only."
  type        = string
  default     = ""
}

variable "kubernetes_version" {
  description = "AKS Kubernetes version. Null uses the default AKS offers."
  type        = string
  default     = null
}

variable "vnet_cidr" {
  description = "Address space of the new virtual network."
  type        = string
  default     = "10.40.0.0/16"
}

variable "node_pool" {
  description = "AKS system node pool."
  type = object({
    vm_size   = optional(string, "Standard_D4ds_v5")
    min_count = optional(number, 3)
    max_count = optional(number, 6)
  })
  default = {}
}

variable "database" {
  description = "Azure Database for PostgreSQL flexible server settings."
  type = object({
    version        = optional(string, "18")
    sku_name       = optional(string, "GP_Standard_D2ds_v5")
    storage_mb     = optional(number, 32768)
    zone_redundant = optional(bool, true)
  })
  default = {}
}

variable "image_tag" {
  description = "Launchpad image tag. Empty uses the chart's appVersion."
  type        = string
  default     = ""
}

variable "oidc" {
  description = "OIDC sign-in, see the launchpad module."
  type = object({
    issuer        = string
    client_id     = string
    client_secret = optional(string, "")
    groups_claim  = optional(string, "groups")
    admin_group   = optional(string, "")
  })
  default = {
    issuer    = ""
    client_id = ""
  }
  sensitive = true
}

variable "gitops" {
  description = "GitOps repository and token, see the launchpad module."
  type = object({
    repository = string
    token      = optional(string, "")
    branch     = optional(string, "main")
  })
  default = {
    repository = ""
  }
  sensitive = true
}

variable "tags" {
  description = "Tags on every Azure resource."
  type        = map(string)
  default     = { app = "agentic-launchpad" }
}
