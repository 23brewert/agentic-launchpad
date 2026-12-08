output "url" {
  description = "Portal URL."
  value       = "https://${var.hostname}"
}

output "load_balancer_ip" {
  description = "IP address of Traefik's load balancer, when the cloud gives one. Point the DNS name at it."
  value       = try(data.kubernetes_service_v1.traefik[0].status[0].load_balancer[0].ingress[0].ip, "")
}

output "load_balancer_hostname" {
  description = "Host name of Traefik's load balancer, when the cloud gives one (AWS). Point the DNS name at it with a CNAME or alias."
  value       = try(data.kubernetes_service_v1.traefik[0].status[0].load_balancer[0].ingress[0].hostname, "")
}

output "admin_email" {
  description = "Local admin email."
  value       = var.admin_email
}

output "admin_password" {
  description = "Local admin password. You enroll a TOTP authenticator on first sign-in."
  value       = try(random_password.admin[0].result, "")
  sensitive   = true
}
