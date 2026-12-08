# Easy install with Terraform

[`deploy/terraform`](../deploy/terraform) creates everything Launchpad needs on
AWS, Azure or Google Cloud in one `terraform apply`: a network, a managed
Kubernetes cluster, managed PostgreSQL, Traefik, cert-manager with a Let's
Encrypt certificate, and the Launchpad chart. It works with Terraform 1.11 or
newer and with OpenTofu.

| Cloud | Kubernetes | PostgreSQL | Load balancer and DNS |
| --- | --- | --- | --- |
| [`aws`](../deploy/terraform/aws) | EKS Auto Mode | RDS for PostgreSQL 18, Multi-AZ | Network Load Balancer; optional Route 53 record |
| [`azure`](../deploy/terraform/azure) | AKS with Azure CNI overlay and Cilium | Azure Database for PostgreSQL flexible server 18, zone redundant, private | Azure Load Balancer; optional Azure DNS record |
| [`gcp`](../deploy/terraform/gcp) | GKE Autopilot | Cloud SQL for PostgreSQL 18, regional, private IP | Network load balancer; optional Cloud DNS record |

[`modules/launchpad`](../deploy/terraform/modules/launchpad) is the part that
runs on any cluster. Use it on its own for RKE2 or a cluster you already have.

PostgreSQL 18 is the default because managed PostgreSQL 19 is still in preview
on these clouds. Launchpad is tested on 19 and works on 18; set
`database.version` (or `engine_version` on AWS) once 19 is generally available.

## Before you start

- The cloud CLI, signed in: `aws`, `az` or `gcloud`. The Kubernetes and Helm
  providers use it to reach the new cluster.
- Terraform 1.11 or newer (or OpenTofu), and `kubectl`.
- A checkout of the Launchpad release you are installing. The module installs
  the chart from `deploy/helm/launchpad` in that checkout.
- A DNS name for the portal. If the cloud's DNS service hosts the zone,
  Terraform creates the record; otherwise create it from the output.
- See [prerequisites.md](prerequisites.md) for what else Launchpad uses
  (identity provider, Rancher and Fleet, registries).

## Install

```sh
git checkout v0.2.0                 # the release you are installing
cd deploy/terraform/aws             # or azure, gcp
cp terraform.tfvars.example terraform.tfvars
# edit terraform.tfvars: region, hostname, acme_email, admin_email
terraform init
terraform apply
```

Then:

1. If Terraform does not manage your DNS zone, point the hostname at
   `load_balancer_hostname` (AWS, CNAME) or `load_balancer_ip` (Azure and
   Google Cloud, A record). cert-manager gets the certificate once the name
   resolves.
2. `terraform output -raw admin_password` gives the local admin's password.
   Open the URL from `terraform output url`, sign in and enroll a TOTP
   authenticator.
3. Register workload clusters under **Admin > Clusters**, as in
   [install.md](install.md#6-register-clusters).

If the first plan fails because the cluster does not exist yet (some provider
versions need the cluster's address at plan time), create the cloud resources
first and run the full apply after:

```sh
terraform apply -target=aws_eks_cluster.this -target=aws_db_instance.this   # AWS
terraform apply
```

## Settings

Every example has the same Launchpad settings; the cloud ones differ.

| Variable | Default | Meaning |
| --- | --- | --- |
| `hostname` | required | Portal DNS name |
| `acme_email` | required | Let's Encrypt account email. Empty means you create the `launchpad-tls` Secret yourself |
| `admin_email` | empty | Built-in local admin. Empty for OIDC only |
| `image_tag` | chart appVersion | Launchpad version to run, for example `0.2.0-rc.1` |
| `oidc` | off | `issuer`, `client_id`, `client_secret`, `groups_claim`, `admin_group` |
| `gitops` | off | `repository` (owner/name), `token`, `branch` for deploys |
| `database` | see each cloud | Size, version and high availability of PostgreSQL |
| `kubernetes_version` / `release_channel` | latest the cloud offers | Cluster version |

Pass secrets such as `oidc.client_secret` and `gitops.token` with
`TF_VAR_oidc` and `TF_VAR_gitops` or your secret manager, not in a committed
`terraform.tfvars`. The module stores them, the generated session key, the
admin password and the database password in Kubernetes Secrets, and they are
also in Terraform state: keep state in an encrypted backend (S3 with KMS, Azure
Storage, GCS) with restricted access.

## What it creates

- **Network:** a VPC or virtual network with private subnets for the cluster
  and database, and NAT for outbound traffic.
- **Cluster:** private nodes with a public API endpoint. Network policies are
  enforced on Azure (Cilium) and Google Cloud (Dataplane V2). On EKS Auto Mode,
  turn on network policy in the node class if you want Launchpad's policies
  enforced.
- **Database:** private, encrypted, with automated backups and deletion
  protection. Launchpad connects over TLS. RDS and Cloud SQL certificates are
  not verified (`sslmode=no-verify`) because their CAs are not in Node's trust
  store and Cloud SQL's certificate does not name the private IP; traffic stays
  on the private network. Azure verifies the certificate.
- **In the cluster:** Traefik (`traefik` namespace) behind a cloud load
  balancer, cert-manager with a `launchpad-letsencrypt` ClusterIssuer (HTTP-01),
  the `launchpad` namespace with the restricted Pod Security Standard, the
  Secrets the chart needs, and the Launchpad release.

## Using the module on an existing cluster

```hcl
module "launchpad" {
  source = "github.com/23brewert/agentic-launchpad//deploy/terraform/modules/launchpad?ref=v0.2.0"

  hostname     = "launchpad.example.com"
  acme_email   = "platform@example.com"
  admin_email  = "admin@example.com"
  database_uri = var.database_uri

  # RKE2 already runs Traefik in kube-system.
  install_ingress_controller   = false
  ingress_controller_namespace = "kube-system"
}
```

Set `install_cert_manager = false` if the cluster already runs cert-manager,
and `extra_values` for any other chart value, for example the gate worker's
verifier config.

## Upgrading and removing

Follow [upgrading.md](upgrading.md) (backup, verify, upgrade notes). Then check out the new release and run `terraform apply`; the API migrates the
database on start. To remove everything, set `database.deletion_protection`
(or `deletion_protection` on Google Cloud) to `false`, apply, then
`terraform destroy`. RDS keeps a final snapshot.

## Checks

CI runs `terraform fmt -check`, `terraform validate` for every example and
`tflint` on each change under `deploy/terraform` (workflow `terraform.yml`).
Provider versions are pinned to the latest minor and kept current by Renovate.
