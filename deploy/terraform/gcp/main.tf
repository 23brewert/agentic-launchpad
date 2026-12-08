resource "google_project_service" "apis" {
  for_each           = toset(["compute.googleapis.com", "container.googleapis.com", "sqladmin.googleapis.com", "servicenetworking.googleapis.com"])
  service            = each.value
  disable_on_destroy = false
}

resource "google_compute_network" "this" {
  name                    = var.name
  auto_create_subnetworks = false
  depends_on              = [google_project_service.apis]
}

resource "google_compute_subnetwork" "this" {
  name                     = var.name
  network                  = google_compute_network.this.id
  region                   = var.region
  ip_cidr_range            = var.subnet_cidr
  private_ip_google_access = true

  secondary_ip_range {
    range_name    = "pods"
    ip_cidr_range = var.pod_cidr
  }
  secondary_ip_range {
    range_name    = "services"
    ip_cidr_range = var.service_cidr
  }
}

resource "google_compute_router" "this" {
  name    = var.name
  region  = var.region
  network = google_compute_network.this.id
}

resource "google_compute_router_nat" "this" {
  name                               = var.name
  router                             = google_compute_router.this.name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"
}

# GKE Autopilot: Google runs the nodes; Dataplane V2 enforces network policies.
resource "google_container_cluster" "this" {
  name                = var.name
  location            = var.region
  enable_autopilot    = true
  network             = google_compute_network.this.id
  subnetwork          = google_compute_subnetwork.this.id
  deletion_protection = var.deletion_protection
  resource_labels     = var.labels

  ip_allocation_policy {
    cluster_secondary_range_name  = "pods"
    services_secondary_range_name = "services"
  }

  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = false
  }

  release_channel {
    channel = var.release_channel
  }
}

module "launchpad" {
  source = "../modules/launchpad"

  hostname    = var.hostname
  acme_email  = var.acme_email
  admin_email = var.admin_email
  image_tag   = var.image_tag
  oidc        = var.oidc
  gitops      = var.gitops

  # Encrypted, without verifying the certificate: Cloud SQL's server certificate
  # does not name the private IP. Traffic stays on the private network.
  database_uri = "postgresql://launchpad:${random_password.db.result}@${google_sql_database_instance.this.private_ip_address}:5432/launchpad?sslmode=no-verify"

  depends_on = [google_container_cluster.this, google_sql_database.launchpad, google_sql_user.launchpad]
}

resource "google_dns_record_set" "portal" {
  count        = var.dns_managed_zone != "" ? 1 : 0
  managed_zone = var.dns_managed_zone
  name         = "${var.hostname}."
  type         = "A"
  ttl          = 300
  rrdatas      = [module.launchpad.load_balancer_ip]
}
