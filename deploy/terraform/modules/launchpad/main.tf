# Installs the Launchpad control plane on an existing cluster: Traefik,
# cert-manager with a Let's Encrypt issuer, the namespace, generated secrets and
# the Launchpad chart. The cloud examples in ../../aws, ../../azure and ../../gcp
# create the cluster and database, then call this module.

locals {
  chart_path  = var.chart_path != "" ? var.chart_path : "${path.module}/../../../helm/launchpad"
  issuer      = "launchpad-letsencrypt"
  tls         = var.acme_email != ""
  local_admin = var.admin_email != ""
  oidc_secret = var.oidc.issuer != "" && var.oidc.client_secret != ""
  gitops      = var.gitops.repository != "" && var.gitops.token != ""
}

resource "helm_release" "traefik" {
  count            = var.install_ingress_controller ? 1 : 0
  name             = "traefik"
  repository       = "https://traefik.github.io/charts"
  chart            = "traefik"
  version          = var.chart_versions.traefik
  namespace        = var.ingress_controller_namespace
  create_namespace = true
  wait             = true

  values = [yamlencode({
    ingressClass = { enabled = true, isDefaultClass = false, name = var.ingress_class }
    providers = {
      kubernetesIngress = { publishedService = { enabled = true } }
    }
    service = merge(
      { type = "LoadBalancer", annotations = var.load_balancer_service.annotations },
      var.load_balancer_service.load_balancer_class != "" ? { spec = { loadBalancerClass = var.load_balancer_service.load_balancer_class } } : {},
    )
  })]
}

resource "helm_release" "cert_manager" {
  count            = var.install_cert_manager ? 1 : 0
  name             = "cert-manager"
  repository       = "oci://quay.io/jetstack/charts"
  chart            = "cert-manager"
  version          = var.chart_versions.cert_manager
  namespace        = "cert-manager"
  create_namespace = true
  wait             = true

  values = [yamlencode({
    crds = { enabled = true }
    # GKE Autopilot does not allow writes to kube-system.
    global = { leaderElection = { namespace = "cert-manager" } }
  })]
}

resource "helm_release" "cluster_issuer" {
  count     = local.tls ? 1 : 0
  name      = "launchpad-cluster-issuer"
  chart     = "${path.module}/charts/cluster-issuer"
  namespace = "cert-manager"

  values = [yamlencode({
    name         = local.issuer
    server       = var.acme_server
    email        = var.acme_email
    ingressClass = var.ingress_class
  })]

  depends_on = [helm_release.cert_manager]
}

resource "kubernetes_namespace_v1" "launchpad" {
  metadata {
    name = var.namespace
    labels = {
      "pod-security.kubernetes.io/enforce" = "restricted"
    }
  }
}

resource "random_bytes" "secret_key" {
  length = 32
}

resource "random_password" "admin" {
  count   = local.local_admin ? 1 : 0
  length  = 24
  special = false
}

resource "kubernetes_secret_v1" "database" {
  metadata {
    name      = "launchpad-database"
    namespace = kubernetes_namespace_v1.launchpad.metadata[0].name
  }
  data = { uri = var.database_uri }
}

resource "kubernetes_secret_v1" "secret_key" {
  metadata {
    name      = "launchpad-secret-key"
    namespace = kubernetes_namespace_v1.launchpad.metadata[0].name
  }
  data = { LAUNCHPAD_SECRET_KEY = random_bytes.secret_key.base64 }

}

resource "kubernetes_secret_v1" "admin" {
  count = local.local_admin ? 1 : 0
  metadata {
    name      = "launchpad-admin"
    namespace = kubernetes_namespace_v1.launchpad.metadata[0].name
  }
  data = { LAUNCHPAD_ADMIN_PASSWORD = random_password.admin[0].result }
}

resource "kubernetes_secret_v1" "oidc" {
  count = local.oidc_secret ? 1 : 0
  metadata {
    name      = "launchpad-oidc"
    namespace = kubernetes_namespace_v1.launchpad.metadata[0].name
  }
  data = { OIDC_CLIENT_SECRET = var.oidc.client_secret }
}

resource "kubernetes_secret_v1" "gitops" {
  count = local.gitops ? 1 : 0
  metadata {
    name      = "launchpad-gitops"
    namespace = kubernetes_namespace_v1.launchpad.metadata[0].name
  }
  data = { token = var.gitops.token }
}

resource "helm_release" "launchpad" {
  name      = "launchpad"
  chart     = local.chart_path
  namespace = kubernetes_namespace_v1.launchpad.metadata[0].name
  wait      = true
  timeout   = 600

  values = concat([yamlencode({
    appUrl = "https://${var.hostname}"
    image  = { tag = var.image_tag }
    secrets = {
      database      = { name = kubernetes_secret_v1.database.metadata[0].name, key = "uri" }
      secretKey     = { name = kubernetes_secret_v1.secret_key.metadata[0].name, key = "LAUNCHPAD_SECRET_KEY" }
      adminPassword = { name = local.local_admin ? kubernetes_secret_v1.admin[0].metadata[0].name : "" }
      oidc          = { name = local.oidc_secret ? kubernetes_secret_v1.oidc[0].metadata[0].name : "" }
      gitops        = { name = local.gitops ? kubernetes_secret_v1.gitops[0].metadata[0].name : "" }
    }
    auth = {
      adminEmail = var.admin_email
      localLogin = local.local_admin
      adminGroup = var.oidc.admin_group
    }
    oidc = {
      issuer      = var.oidc.issuer
      clientId    = var.oidc.client_id
      groupsClaim = var.oidc.groups_claim
    }
    gitops = {
      repository = var.gitops.repository
      branch     = var.gitops.branch
    }
    ingress = {
      className   = var.ingress_class
      hosts       = [var.hostname]
      annotations = local.tls ? { "cert-manager.io/cluster-issuer" = local.issuer } : {}
      tls         = [{ secretName = "launchpad-tls", hosts = [var.hostname] }]
    }
    networkPolicy = {
      ingressController = {
        namespaceSelector = { matchLabels = { "kubernetes.io/metadata.name" = var.ingress_controller_namespace } }
        podSelector       = {}
      }
    }
  })], var.extra_values)

  depends_on = [helm_release.traefik, helm_release.cluster_issuer]
}

data "kubernetes_service_v1" "traefik" {
  count = var.install_ingress_controller ? 1 : 0
  metadata {
    name      = "traefik"
    namespace = var.ingress_controller_namespace
  }
  depends_on = [helm_release.traefik]
}
