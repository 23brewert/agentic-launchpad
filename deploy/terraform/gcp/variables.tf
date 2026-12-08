variable "project_id" {
  description = "Google Cloud project ID."
  type        = string
}

variable "region" {
  description = "Google Cloud region."
  type        = string
  default     = "us-central1"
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

variable "dns_managed_zone" {
  description = "Cloud DNS managed zone (its name, not the domain) that holds hostname. Leave empty to create the record yourself from the load_balancer_ip output."
  type        = string
  default     = ""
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

variable "release_channel" {
  description = "GKE release channel: RAPID, REGULAR or STABLE."
  type        = string
  default     = "REGULAR"
}

variable "deletion_protection" {
  description = "Protect the GKE cluster and Cloud SQL instance from terraform destroy."
  type        = bool
  default     = true
}

variable "subnet_cidr" {
  description = "Primary range of the cluster subnet. Pods use 10.48.0.0/14 and services 10.52.0.0/20 unless changed below."
  type        = string
  default     = "10.40.0.0/20"
}

variable "pod_cidr" {
  description = "Secondary range for pods."
  type        = string
  default     = "10.48.0.0/14"
}

variable "service_cidr" {
  description = "Secondary range for services."
  type        = string
  default     = "10.52.0.0/20"
}

variable "database" {
  description = "Cloud SQL for PostgreSQL settings."
  type = object({
    version  = optional(string, "POSTGRES_18")
    tier     = optional(string, "db-custom-2-7680")
    disk_gb  = optional(number, 20)
    regional = optional(bool, true)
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

variable "labels" {
  description = "Labels on every Google Cloud resource that takes them."
  type        = map(string)
  default     = { app = "agentic-launchpad" }
}
