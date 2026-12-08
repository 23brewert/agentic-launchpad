module "launchpad" {
  source = "../modules/launchpad"

  hostname    = var.hostname
  acme_email  = var.acme_email
  admin_email = var.admin_email
  image_tag   = var.image_tag
  oidc        = var.oidc
  gitops      = var.gitops

  # TLS to RDS without verifying the certificate: the RDS CA is not in Node's
  # trust store. Traffic stays inside the VPC.
  database_uri = "postgresql://launchpad:${random_password.db.result}@${aws_db_instance.this.address}:5432/launchpad?sslmode=no-verify"

  load_balancer_service = {
    load_balancer_class = "eks.amazonaws.com/nlb"
    annotations = {
      "service.beta.kubernetes.io/aws-load-balancer-scheme" = "internet-facing"
    }
  }

  depends_on = [aws_eks_cluster.this]
}

resource "aws_route53_record" "portal" {
  count   = var.route53_zone_id != "" ? 1 : 0
  zone_id = var.route53_zone_id
  name    = var.hostname
  type    = "CNAME"
  ttl     = 300
  records = [module.launchpad.load_balancer_hostname]
}
