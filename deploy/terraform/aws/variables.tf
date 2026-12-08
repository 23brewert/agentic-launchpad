variable "region" {
  description = "AWS region."
  type        = string
  default     = "us-east-1"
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

variable "route53_zone_id" {
  description = "Route 53 hosted zone for hostname. Leave empty to create the DNS record yourself from the load_balancer_hostname output."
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

variable "kubernetes_version" {
  description = "EKS Kubernetes version. Null uses the latest EKS offers."
  type        = string
  default     = null
}

variable "vpc_cidr" {
  description = "CIDR of the new VPC."
  type        = string
  default     = "10.40.0.0/16"
}

variable "database" {
  description = "RDS for PostgreSQL settings."
  type = object({
    engine_version      = optional(string, "18")
    instance_class      = optional(string, "db.t4g.medium")
    allocated_storage   = optional(number, 20)
    multi_az            = optional(bool, true)
    deletion_protection = optional(bool, true)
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
  description = "Tags on every AWS resource."
  type        = map(string)
  default     = { app = "agentic-launchpad" }
}
