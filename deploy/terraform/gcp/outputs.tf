output "url" {
  description = "Portal URL."
  value       = module.launchpad.url
}

output "load_balancer_ip" {
  description = "Point the portal DNS name here (A record) if Terraform does not manage the record."
  value       = module.launchpad.load_balancer_ip
}

output "kubeconfig_command" {
  description = "Command that adds the cluster to your kubeconfig."
  value       = "gcloud container clusters get-credentials ${google_container_cluster.this.name} --region ${var.region} --project ${var.project_id}"
}

output "admin_password" {
  description = "Local admin password: terraform output -raw admin_password."
  value       = module.launchpad.admin_password
  sensitive   = true
}
