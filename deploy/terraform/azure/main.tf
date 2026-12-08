resource "azurerm_resource_group" "this" {
  name     = var.name
  location = var.location
  tags     = var.tags
}

resource "azurerm_virtual_network" "this" {
  name                = var.name
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  address_space       = [var.vnet_cidr]
  tags                = var.tags
}

resource "azurerm_subnet" "aks" {
  name                 = "aks"
  resource_group_name  = azurerm_resource_group.this.name
  virtual_network_name = azurerm_virtual_network.this.name
  address_prefixes     = [cidrsubnet(var.vnet_cidr, 4, 0)]
}

resource "azurerm_subnet" "db" {
  name                 = "postgres"
  resource_group_name  = azurerm_resource_group.this.name
  virtual_network_name = azurerm_virtual_network.this.name
  address_prefixes     = [cidrsubnet(var.vnet_cidr, 8, 255)]

  delegation {
    name = "postgres"
    service_delegation {
      name    = "Microsoft.DBforPostgreSQL/flexibleServers"
      actions = ["Microsoft.Network/virtualNetworks/subnets/join/action"]
    }
  }
}

# Azure CNI overlay with the Cilium data plane, so Launchpad's network policies are enforced.
resource "azurerm_kubernetes_cluster" "this" {
  name                      = var.name
  location                  = azurerm_resource_group.this.location
  resource_group_name       = azurerm_resource_group.this.name
  dns_prefix                = var.name
  kubernetes_version        = var.kubernetes_version
  sku_tier                  = "Standard"
  automatic_upgrade_channel = "stable"
  oidc_issuer_enabled       = true
  workload_identity_enabled = true
  tags                      = var.tags

  default_node_pool {
    name                 = "system"
    vm_size              = var.node_pool.vm_size
    vnet_subnet_id       = azurerm_subnet.aks.id
    auto_scaling_enabled = true
    min_count            = var.node_pool.min_count
    max_count            = var.node_pool.max_count
    zones                = ["1", "2", "3"]
  }

  identity {
    type = "SystemAssigned"
  }

  # Fixed node pools; set mode to "Auto" for node auto-provisioning.
  node_provisioning_profile {
    mode = "Manual"
  }

  network_profile {
    network_plugin      = "azure"
    network_plugin_mode = "overlay"
    network_data_plane  = "cilium"
    network_policy      = "cilium"
  }
}

module "launchpad" {
  source = "../modules/launchpad"

  hostname     = var.hostname
  acme_email   = var.acme_email
  admin_email  = var.admin_email
  image_tag    = var.image_tag
  oidc         = var.oidc
  gitops       = var.gitops
  database_uri = "postgresql://launchpad:${random_password.db.result}@${azurerm_postgresql_flexible_server.this.fqdn}:5432/launchpad?sslmode=verify-full"

  depends_on = [azurerm_kubernetes_cluster.this, azurerm_postgresql_flexible_server_database.launchpad]
}

resource "azurerm_dns_a_record" "portal" {
  count               = var.dns_zone.name != "" ? 1 : 0
  name                = trimsuffix(trimsuffix(var.hostname, var.dns_zone.name), ".")
  zone_name           = var.dns_zone.name
  resource_group_name = var.dns_zone.resource_group_name
  ttl                 = 300
  records             = [module.launchpad.load_balancer_ip]
}
