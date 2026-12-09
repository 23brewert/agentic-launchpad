variable "hostname" {
  description = "Public DNS name of the portal, for example launchpad.example.com."
  type        = string
}

variable "acme_email" {
  description = "Email for Let's Encrypt expiry notices. Leave empty to bring your own certificate in the launchpad-tls Secret."
  type        = string
  default     = ""
}

variable "acme_server" {
  description = "ACME directory. Use the staging directory while testing to avoid rate limits."
  type        = string
  default     = "https://acme-v02.api.letsencrypt.org/directory"
}

variable "namespace" {
  description = "Namespace for Launchpad."
  type        = string
  default     = "launchpad"
}

variable "chart_path" {
  description = "Path to the Launchpad Helm chart. Defaults to deploy/helm/launchpad in this checkout."
  type        = string
  default     = ""
}

variable "image_tag" {
  description = "Launchpad image version, for example 0.2.0, 0.2.0-rc.1 or a main build such as 0.2.0-main.42. Empty uses the chart's appVersion. main and latest also work but are pulled on every start; pin a version for multi-environment setups."
  type        = string
  default     = ""

  validation {
    condition     = contains(["", "main", "latest"], var.image_tag) || can(regex("^v?[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$", var.image_tag))
    error_message = "image_tag must be a version such as 0.2.0 or 0.2.0-main.42, or main or latest (pulled on every start; pin a version for multi-environment setups)."
  }
}

variable "database_uri" {
  description = "PostgreSQL connection URI for Launchpad."
  type        = string
  sensitive   = true
}

variable "admin_email" {
  description = "Email of the built-in local admin. Empty skips the local admin (OIDC only)."
  type        = string
  default     = ""
}

variable "oidc" {
  description = "OIDC sign-in. Leave issuer empty for local sign-in only."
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
  description = "GitOps repository Fleet watches (owner/name) and a token with contents read and write on it. Deploys stay off until both are set."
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

variable "install_ingress_controller" {
  description = "Install Traefik as the ingress controller. Turn off when the cluster already has one and set ingress_class."
  type        = bool
  default     = true
}

variable "ingress_class" {
  description = "Ingress class Launchpad's Ingress uses."
  type        = string
  default     = "traefik"
}

variable "ingress_controller_namespace" {
  description = "Namespace of the ingress controller, allowed through Launchpad's network policies."
  type        = string
  default     = "traefik"
}

variable "load_balancer_service" {
  description = "Settings for Traefik's LoadBalancer Service: cloud annotations and an optional loadBalancerClass."
  type = object({
    annotations         = optional(map(string), {})
    load_balancer_class = optional(string, "")
  })
  default = {}
}

variable "install_cert_manager" {
  description = "Install cert-manager. Turn off when the cluster already runs it; the ClusterIssuer is still created when acme_email is set."
  type        = bool
  default     = true
}

variable "extra_values" {
  description = "Extra Helm values for the Launchpad chart, as YAML documents. Applied last."
  type        = list(string)
  default     = []
}

variable "chart_versions" {
  description = "Versions of the third-party charts this module installs. Renovate keeps the defaults current."
  type = object({
    traefik      = optional(string, "42.3.0")
    cert_manager = optional(string, "v1.21.3")
  })
  default = {}
}
