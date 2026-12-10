# First cluster checklist

Everything a workload cluster needs before its first deploy, in the order to
set it up, with a check for each step. Launchpad refuses a deploy it can tell
will not work (a missing operator, an ingress class the cluster does not have)
and says what to fix, but some steps, such as DNS and the Fleet root GitRepo,
only show up as an app that never answers. Work through this list once per
cluster.

The control plane comes first: [install.md](install.md) (or
[homelab.md](homelab.md)), with every chart value in
[helm-values.md](helm-values.md).

## 1. Register the cluster and its agent

In the portal, **Admin > Clusters > Add cluster**. Give it a unique name and the
base domain its apps get hosts under, such as `apps.example.internal`, then
apply the commands the wizard shows on the cluster.

**Check:** the cluster shows **Reporting** within a minute, and its agent
version is not marked outdated.

## 2. Fleet reaches the cluster and watches the deployments repository

1. Import the cluster into Rancher under the same name (clusters Rancher
   created are already imported). A cluster that runs its own Rancher is
   `local` in its own Fleet: pick **Runs its own Rancher** on its **Fleet** tab.
2. For a private deployments repository, create the read-only Git secret Fleet
   uses, in the Fleet workspace (`fleet-default` for clusters a central Rancher
   manages, `fleet-local` for Rancher's own cluster):

   ```sh
   kubectl -n fleet-default create secret generic gitops-read --type kubernetes.io/basic-auth \
     --from-literal=username=git --from-literal=password='<read-only token>'
   ```

3. Apply the root GitRepo the cluster's **Fleet** tab shows. It watches the
   **deployments** repository (the chart's `gitops.repository`), not the
   Launchpad code repository and not an app's repository: `fleet/gitrepos`
   for central clusters, `fleet/clusters/<name>/gitrepos` for standalone ones.

**Check:** the **Fleet** tab says the root GitRepo is watching (state `ok`).
After the first deploy, `get_environments` shows `gitops.state: synced`.
`missing` there means the root GitRepo is not applying the folder.

## 3. Launchpad can write to the deployments repository

A fine-grained token with **Contents: read and write** on that repository only
(`secrets.gitops`), or a GitHub App (`gitops.githubApp` and
`secrets.gitopsApp`). See [homelab.md](homelab.md#4-gitops-repository).

**Check:** the first deploy answers with a commit. `gitops_permission_denied`
names the repository and the permission it lacks.

## 4. Ingress: class, controller namespace and DNS

On the cluster's **Network** tab:

- **Ingress class:** the IngressClass the cluster's controller serves, as in
  `kubectl get ingressclass` (`traefik` for RKE2's bundled Traefik, `nginx` for
  ingress-nginx). Empty uses the default class. A deploy is refused with
  `ingress_class_missing` when the cluster has no such class.
- **Ingress controller namespaces:** where the controller's pods run
  (`kube-system` for RKE2's bundled controllers, or the namespace you installed
  one in, such as `traefik`). Each environment's network policy lets only
  these in.

Point a wildcard DNS record, `*.<base domain>`, at the ingress controller's
address.

**Check:** `dig +short anything.<base domain>` answers with the ingress address.

## 5. HTTPS with cert-manager

1. Install cert-manager and create a ClusterIssuer: ACME, Vault PKI, or your
   private CA ([integrations.md](integrations.md#3-cert-manager-and-trust-manager)).
2. Choose where the issuer is set:
   - For every cluster: the chart's `tls.clusterIssuer`, `tls.issuerKind` and
     `tls.redirect`.
   - For this cluster only: **Network > HTTPS > Use an issuer on this cluster**,
     with **Redirect plain HTTP to HTTPS** (rendered for Traefik and
     ingress-nginx).
3. Redeploy each environment. Apps need no change: launchpad.yaml has no TLS
   field.

**Check:** `kubectl get clusterissuer` shows it `Ready`, and after a deploy
`kubectl -n <namespace> get certificate` shows each `<service>-tls` `Ready`.
`get_policy` lists the cluster with `https: true`.

## 6. Operators for catalog services and secrets

Install only what your apps declare. The cluster's **Components** tab lists
each operator and whether it is installed.

| launchpad.yaml | Operator |
| --- | --- |
| `kind: postgres` | CloudNativePG |
| `kind: redis` | Redis Operator (OT-Container-Kit) |
| `kind: bucket` | MinIO Operator |
| `secrets:` | External Secrets Operator |

[integrations.md](integrations.md#1-catalog-operators) has the Helm commands. A
deploy that needs a missing operator is refused with `operators_missing` and the
commands to run.

Then allow an image for each catalog kind: the chart's `catalogImages`, or
**Admin > Images and mirrors > Catalog service images**. Redis has no default
image.

**Check:** the **Components** tab shows the operators installed, and
`get_service_catalog` shows each kind available.

## 7. Registry mirrors

If the nodes cannot reach `quay.io`, `ghcr.io` or Docker Hub directly, list a
mirror for each in RKE2's `/etc/rancher/rke2/registries.yaml` on every node and
restart RKE2 ([integrations.md](integrations.md#registry-mirrors-on-the-nodes)).

**Check:** pods do not sit in `ImagePullBackOff`. `get_environments` reports
the reason when they do.

## 8. Monitoring (optional)

If Prometheus scrapes your apps (for example Rancher Monitoring in
`cattle-monitoring-system`), add its namespace under **Network > Monitoring
namespaces** so exporters such as Redis on 9121 can be reached.

## 9. Secret store (optional)

For apps that declare `secrets:`, connect a store under **Admin > Secret
stores**. [secrets.md](secrets.md) has the providers and a worked example for
HashiCorp Vault running in the cluster.

**Check:** the store shows **Ready**, and `kubectl get externalsecrets -A`
shows `SecretSynced` after a deploy.

## 10. Alert channels (optional)

Notification channel secrets (Slack, Teams or webhook URLs, SMTP passwords)
live in one Kubernetes Secret, one key each, named by the chart value
`secrets.channels.name`. A channel names a **key** in that Secret, such as
`smtp-password`, never the value itself; saving a channel whose key is missing
is refused. See [capacity.md](capacity.md).

## Try it

Deploy a small app with one exposed service and check, in order:

1. The deploy answers with a commit and `applied: pending`.
2. `get_environments` shows `gitops.state: synced`, then the service ready.
   A `podProblem` on a service says why it is not, such as an image pull or a
   failing health check.
3. The URL answers, over https when step 5 is set.
