# Troubleshooting

Problems found while bringing up real clusters, and their fixes. Names here are
examples: replace `example.internal`, the namespaces and addresses with your own.

| Symptom | Section |
| --- | --- |
| Connection map shows ingress or Prometheus traffic as denied | [Denied flows from the ingress controller or Prometheus](#denied-flows-from-the-ingress-controller-or-prometheus) |
| Launchpad's own portal or API unreachable through the ingress | [Launchpad's own network policy](#launchpads-own-network-policy) |
| Environment URL serves the ingress controller's default certificate | [HTTPS: default certificate instead of your issuer](#https-default-certificate-instead-of-your-issuer) |
| Deploy refused with `ingress_class_missing` | [Ingress class](#ingress-class) |
| Deploy fails with `gitops_permission_denied` (401 or 403) | [GitOps repository 403](#gitops-repository-403) |
| Gate fails with `401, authentication required`, or app pods `ImagePullBackOff` on a private image | [Private registry images](#private-registry-images) |
| Project shows **Not readable** or deploy refused with `repo_not_accessible` | [Source repository not readable](#source-repository-not-readable) |
| Cluster agent `ErrImagePull` or `ImagePullBackOff` | [Cluster agent image pull](#cluster-agent-image-pull) |
| Cluster agent `x509: certificate signed by unknown authority` on a second cluster | [Private CA on additional clusters](#private-ca-on-additional-clusters) |
| Runtime monitoring or connection map stays empty | [Runtime monitoring settings](#runtime-monitoring-settings) |
| `no matches for kind "TracingPolicy"` | [Tetragon policies applied too early](#tetragon-policies-applied-too-early) |
| Secret store shows `permission denied` or `invalid audience` from Vault | [Vault as a secret store](#vault-as-a-secret-store) |
| Notification channel fails with `ENOENT ... /etc/launchpad/channels/...` | [Notification channel secret key](#notification-channel-secret-key) |
| Ingress IP changes after a reboot, or app hostnames do not resolve | [MetalLB address and wildcard DNS](#metallb-address-and-wildcard-dns) |
| Deploy refused with `load_balancers_not_allowed` or `strip_path_unsupported` | [Ports and path stripping](#ports-and-path-stripping) |
| Deploy refused with `dependency_not_shared`, or a shared database's `_URL` is empty | [Shared PostgreSQL](#shared-postgresql) |
| Deploy refused with `budget_cap_exceeded` | [Budget hard cap](#budget-hard-cap) |
| OIDC sign-in fails with `not_provisioned`, or the IdP's SCIM test fails | [SCIM provisioning](#scim-provisioning) |
| Backup job fails | [Database backup job](#database-backup-job) |
| Spend page cannot reach OpenCost on another cluster | [OpenCost on another cluster](#opencost-on-another-cluster) |
| Pods stuck or nodes `NotReady` after changing the CNI | [Cilium migration](cilium-migration.md) (risky) |

The [homelab guide](homelab.md#when-something-is-stuck) has a shorter table for
sign-in, gates and private CA problems.

## Denied flows from the ingress controller or Prometheus

Every environment starts from deny-all. Launchpad only lets in the ingress
controller and scrapers from the namespaces set on the cluster.

1. Open **Admin > Clusters > (cluster) > Network**. Set **Ingress controller
   namespaces** to where the controller runs (for example `traefik`; RKE2's
   bundled controllers run in `kube-system`). Set **Monitoring namespaces** to
   where Prometheus runs (for example `monitoring`).
2. Deploy each environment again. The answer should say `changed: true`; an
   unchanged deploy means the policies already matched.
3. Check the policies in the environment's namespace:

   ```sh
   kubectl -n shop-dev get networkpolicy allow-ingress-controller allow-monitoring -o yaml
   ```

   Both should list your namespaces under `namespaceSelector`.

The connection map counts 24 hours of flows. Drops from before the fix stay in
the count; once traffic is allowed after the last drop the map shows them as
stopped rather than denied (cluster agents from this release on).

If new drops keep arriving after the policies are right, check whether the
controller runs with `hostNetwork: true`. Its traffic then comes from the node's
address, not from a pod in its namespace, so a namespace rule cannot match it.
Run the controller on the pod network (the default for the Traefik and
ingress-nginx charts) behind a LoadBalancer Service instead.

## Launchpad's own network policy

The Launchpad chart's NetworkPolicies let only the ingress controller reach the
portal and API. The default is `kube-system`. When the controller runs
elsewhere, set it in your values:

```yaml
networkPolicy:
  ingressController:
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: traefik
```

See [Helm values](helm-values.md) for `networkPolicy.extraApiIngress` (for
example a Prometheus namespace) and `networkPolicy.egress`.

## HTTPS: default certificate instead of your issuer

A browser warning showing the controller's self-signed default certificate (for
Traefik, `TRAEFIK DEFAULT CERT`) means the Ingress has no TLS section, so no
issuer is set for the cluster. Set one on the cluster's **Network** tab, or
`tls.clusterIssuer` in the chart for every cluster, and deploy again. Then:

```sh
kubectl -n shop-dev get ingress -o yaml | grep -A3 "cert-manager.io\|tls:"
kubectl -n shop-dev get certificate
```

A Certificate that stays `False` names the problem in
`kubectl -n shop-dev describe certificate`. With an `Issuer` (not a
`ClusterIssuer`), the Issuer must exist in every environment namespace.
HTTPS is never set in `launchpad.yaml`; see [launchpad.yaml](launchpad-yaml.md).

## Ingress class

A deploy is refused with `ingress_class_missing` when the cluster serves no
IngressClass of the configured name. The answer lists the classes it has.
Check with `kubectl get ingressclass`, then set the class on the cluster's
**Network** tab.

## GitOps repository 403

`gitops_permission_denied` means Launchpad's GitOps credentials cannot write
the deployments repository. It is platform configuration, not the app.

- Fine-grained token: **Contents: read and write** on the deployments
  repository, and the token not expired.
- GitHub App: installed on that repository with **Contents: read and write**;
  `gitops.githubApp.appId` and `.installationId` match.
- Branch protection on the deployment branch blocks the push: allow the token
  or app to push, or use a branch without protection.
- The repository name in `gitops.repository` is the deployments repository,
  not an application's code repository.

## Cluster agent image pull

`ErrImagePull` on the cluster agent means the nodes cannot fetch its image.

```sh
kubectl -n launchpad-system describe pod -l app.kubernetes.io/name=launchpad-cluster-agent | tail -20
```

- **No route to the registry.** Add a mirror for the agent's registry in
  `/etc/rancher/rke2/registries.yaml` on every node, then restart
  `rke2-server` or `rke2-agent` on that node:

  ```yaml
  mirrors:
    ghcr.io:
      endpoint:
        - "https://registry.example.internal"
  configs:
    "registry.example.internal":
      auth:
        username: puller
        password: "<token>"
      tls:
        ca_file: /etc/rancher/rke2/ca.crt
  ```

- **The registry needs a sign-in.** Put the credentials under `configs` as
  above (the node uses them for every pull), or create an image pull Secret
  in `launchpad-system` and add it to the agent Deployment's
  `imagePullSecrets`.
- **Wrong tag.** The agent's tag must exist. The Clusters page offers only the
  control plane's own version.

## Private CA on additional clusters

Every cluster whose agent calls a Launchpad served with a private CA needs the
CA as ConfigMap `launchpad-ca` in `launchpad-system`, not only the first one:

```sh
kubectl -n launchpad-system create configmap launchpad-ca --from-file=ca.crt=./ca.crt
kubectl -n launchpad-system rollout restart deploy/cluster-agent
```

The install wizard's **Private CA** field puts it in the manifest for you.

## Runtime monitoring settings

The agent reads runtime signals only when told to. Set these on the cluster
agent Deployment ([runtime.md](runtime.md) has the details):

| Variable | Value | Turns on |
| --- | --- | --- |
| `LAUNCHPAD_TRAFFIC_SOURCE` | `hubble` | Request and error metrics from Hubble |
| `LAUNCHPAD_RUNTIME_SOURCES` | `tetragon,hubble-drops` | Runtime findings |
| `LAUNCHPAD_FLOW_SOURCE` | `hubble-relay` | Connection map |
| `LAUNCHPAD_HUBBLE_RELAY_ADDR` | `hubble-relay.kube-system.svc:80` | Relay address, when not the default |

`kubectl -n launchpad-system logs deploy/cluster-agent | head` shows which are
on; a source it cannot read logs the reason.

## Tetragon policies applied too early

Tetragon's operator creates the TracingPolicy CRD a little after the Helm
install returns, so applying policies at once fails with
`no matches for kind "TracingPolicy"`. Wait for the CRD, then apply:

```sh
kubectl wait --for condition=established --timeout=120s crd/tracingpolicies.cilium.io
kubectl apply -f deploy/runtime/tracing-policies.yaml
```

## Vault as a secret store

The worked example is in [secrets.md](secrets.md#example-hashicorp-vault-in-the-cluster).
Common snags:

- **Kubernetes auth already enabled** (for example for cert-manager). Do not
  enable it again or rewrite its config; only add the `launchpad` policy and
  role.
- **ServiceAccount field.** It is the ServiceAccount External Secrets signs in
  as, in the External Secrets namespace (`external-secrets`), not the app's.
  It must match `bound_service_account_names` and
  `bound_service_account_namespaces` on the role.
- **`invalid audience`**: the role's `audience` and the store's audience
  differ. Use the same value on both (the example uses `vault`).
- **`permission denied`**: the role's policy does not cover the path. Check
  the KV mount and version (`secret`, v2 reads `secret/data/...`).
- **Vault outside the cluster**: `kubernetes_host` must be the API server
  address Vault can reach, and Vault needs the cluster's CA
  (`kubernetes_ca_cert`).
- **Sealed after a restart.** Vault comes back sealed after a node or pod
  restart; unseal it before deploying.

## Notification channel secret key

The channel's secret field takes the **key name** inside the channels Secret,
not the password or URL itself. Create the Secret and point the field at the
key:

```sh
kubectl -n launchpad create secret generic launchpad-channels --from-literal=smtp-password='<password>'
```

Set `secrets.channels.name: launchpad-channels` in the chart, then enter
`smtp-password` in the field. Saving checks that the key exists. If a real
value was typed into the field before, rotate it.

## MetalLB address and wildcard DNS

Hosted apps live under a wildcard name, so the ingress controller needs an
address that never changes.

1. Give MetalLB a pool **outside** the DHCP server's range, so no device can
   be handed the same address:

   ```yaml
   apiVersion: metallb.io/v1beta1
   kind: IPAddressPool
   metadata: { name: services, namespace: metallb-system }
   spec:
     addresses: ["192.0.2.240-192.0.2.250"]
   ---
   apiVersion: metallb.io/v1beta1
   kind: L2Advertisement
   metadata: { name: services, namespace: metallb-system }
   spec:
     ipAddressPools: [services]
   ```

2. Pin the controller's Service to one address with the annotation
   `metallb.io/loadBalancerIPs: 192.0.2.240`
   (`metallb.universe.tf/loadBalancerIPs` on older MetalLB releases).
3. Point a wildcard record at it: `*.apps.example.internal` to `192.0.2.240`.
   Check with `dig +short anything.apps.example.internal`.
4. Set the cluster's base domain to `apps.example.internal` on its **Network**
   tab.

## OpenCost on another cluster

When Launchpad runs on a different cluster from OpenCost, expose OpenCost's API
to Launchpad only. It has no authentication of its own.

1. An Ingress for the `opencost` Service (port 9003) on an internal name, with
   a Traefik IP allowlist that admits only the Launchpad cluster's egress
   addresses:

   ```yaml
   apiVersion: traefik.io/v1alpha1
   kind: Middleware
   metadata: { name: launchpad-only, namespace: opencost }
   spec:
     ipAllowList:
       sourceRange: ["192.0.2.0/28"]
   ```

   and on the Ingress:
   `traefik.ingress.kubernetes.io/router.middlewares: opencost-launchpad-only@kubernetescrd`.
2. Set `externalTrafficPolicy: Local` on the Traefik Service. Otherwise nodes
   forward with their own address and the allowlist sees the node, not the
   caller.
3. If the Launchpad chart restricts egress (`networkPolicy.egress`), allow the
   API to reach that address on 443.
4. Set the URL on the cluster in the portal and press **Collect now** on the
   Spend page.

See [costs.md](costs.md#make-it-reachable-from-launchpad).

## Private registry images

A gate that fails with `401, authentication required` means the gate worker
cannot read the image. App pods in `ImagePullBackOff` with `unauthorized` mean
the cluster cannot. They need separate credentials:

- **Gate worker**: create a read-only `docker-registry` Secret in Launchpad's
  namespace and set `worker.registryAuth.secretName` to it, then register or
  promote the image again.
- **App pods**: add a registry credential under **Admin > Secret stores >
  Private registries**, pointing at a username and token in a secret store,
  then deploy again. Check the environment got it:

  ```sh
  kubectl -n shop-dev get externalsecret registry-ghcr -o wide
  kubectl -n shop-dev get serviceaccount web -o jsonpath='{.imagePullSecrets}'
  ```

  An ExternalSecret that is not `SecretSynced` usually means a wrong key or
  property name; `kubectl describe` shows the store's error.

Making the package public also works, but exposes the image to everyone. Full
steps: [Private registries and source repositories](private-repositories.md).

## Source repository not readable

The project page's **Source repository** panel shows the last check. For
`not_found` on a private GitHub repository, Launchpad has no credentials that
can see it: install the GitOps GitHub App on the repository (or set
`sourceCheck.githubAppInstallationId` to the installation that covers it), or
give a token in `secrets.sourceToken`. Then use **Check again**.

`changed` means a different repository now sits at the URL, for example after
a delete and re-create. Confirm with the repository's owner that it is the
right one before checking again; a person can also point the project at the
correct URL with **Change repository**. See
[private-repositories.md](private-repositories.md#source-repository-check).

## Budget hard cap

The deploy adds more estimated monthly cost than a hard-capped budget has left this month. The answer lists each budget, its amount and the projected spend.

- Lower replicas, resource requests or volume sizes. A deploy that costs the same as the last one or less is never refused.
- Check the prices estimates use (`GET /api/v1/cost-rates`). Until an admin sets them, OpenCost's defaults apply, which may be far from what your clusters cost.
- Ask someone with `budget.manage` on the budget to raise it, or to deploy from the portal with a reason. Agents cannot override a cap. See [costs.md](costs.md#hard-caps).

## SCIM provisioning

- **IdP test connection fails with 401**: the token is wrong, revoked, or was pasted without the `lp_scim_` prefix. Create a new one under **Admin > Identity provisioning**.
- **404 from the IdP**: the base URL must end in `/scim/v2`, and your ingress must route `/scim` to the API. The chart's ingress does.
- **`not_provisioned` at sign-in**: `auth.scimRequired` is on and the IdP has not pushed this person. Assign them to the application in the IdP and wait for the next sync, or turn the setting off. The local admin can still sign in.
- **A person has two accounts**: they signed in with an email that differs from the one SCIM sent. Make the IdP send the same email, or map `externalId` to the ID token's `sub`. See [scim.md](scim.md#how-accounts-link).

## Database backup job

```bash
kubectl -n launchpad get jobs -l app.kubernetes.io/component=db-backup
kubectl -n launchpad logs job/<job> -c dump
kubectl -n launchpad logs job/<job> -c upload
```

- **`server version mismatch`** in `dump`: `backup.image` is older than the database server. Set its tag to your server's major version.
- **`Permission denied` writing `/backup`**: the volume does not honor `fsGroup`. Set `backup.runAsUser` to the UID that owns the volume, or use `persistence.existingClaim`.
- **Timeout or `Could not connect`** in `upload`: with `networkPolicy.egress` set, add a rule for the S3 endpoint. With a private CA, set `trustedCA` so the upload trusts it.
- **`AccessDenied`**: the keys in `backup.s3.secretName` need `s3:PutObject` on the bucket and prefix.

## Ports and path stripping

- **`load_balancers_not_allowed`**: the app marks a port `public` and the cluster does not allow load balancers. A platform admin turns on **Allow load balancers** on the cluster's **Network** tab, once the cluster has a load balancer implementation (MetalLB, kube-vip or the cloud's). Without one, the `<service>-public` Service stays `Pending` with no external address.
- **`strip_path_unsupported`**: `ingress.stripPath` works on Traefik and ingress-nginx. On other ingress classes, serve the prefix in the app and leave `stripPath` out.

## Shared PostgreSQL

- **`dependency_not_shared`**: the message says which step is missing. The owner project must list the consumer in the dependency's `shareWith` and deploy the same environment first, on the same cluster.
- **The consumer's pods fail with a missing secret `shared-<name>`**: check the External Secret, `kubectl -n <consumer>-<env> describe externalsecret shared-<name>`. `forbidden` means the owner's Role is missing (the owner has not deployed with `shareWith`); `not found` means the cluster agent has not created the password secret in the owner's namespace yet.
- **CloudNativePG does not create the role**: the password secret `<dependency>-share-<consumer>` must be `kubernetes.io/basic-auth` with the label `cnpg.io/reload: "true"`. Agents older than this release create it as Opaque; upgrade the agent, delete the secret, and the agent creates it again.

## Canary and blue-green releases

- **`operators_missing` naming Argo Rollouts**: install it on the cluster with the commands in the message, then deploy again.
- **Promote or Abort answers `agent_unavailable`**: the cluster agent is older than this release or lacks the rollouts permissions. Upgrade it and re-apply `deploy/cluster-agent/rbac.yaml`.
- **Promote answers 403 in prod**: promoting there needs `promotion.approve`. Ask a project maintainer, or abort instead.
- **The canary weight does not match the traffic you see**: off ingress-nginx, the split follows the share of pods. With 2 replicas a 20% step still runs one new pod out of 2 or 3. Raise `replicas` for finer steps.
- **The preview host does not answer**: `preview: true` only applies to `blueGreen` with an ingress, and the preview host needs DNS like the main one (a wildcard on the base domain covers it).
