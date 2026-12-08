output "url" {
  description = "Portal URL."
  value       = module.launchpad.url
}

output "load_balancer_hostname" {
  description = "Point the portal DNS name here (CNAME) if Terraform does not manage the record."
  value       = module.launchpad.load_balancer_hostname
}

output "kubeconfig_command" {
  description = "Command that adds the cluster to your kubeconfig."
  value       = "aws eks update-kubeconfig --region ${var.region} --name ${aws_eks_cluster.this.name}"
}

output "admin_password" {
  description = "Local admin password: terraform output -raw admin_password."
  value       = module.launchpad.admin_password
  sensitive   = true
}
