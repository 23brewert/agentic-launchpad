# Homelab quickstart

This guide takes a small lab from nothing to an AI agent shipping an app to a
dev environment: Launchpad on an RKE2 cluster managed by Rancher, PostgreSQL in
a separate VM, authentik for sign-in, Fleet for deploys and an internal CA for
TLS. It trades some of the production defaults for a shorter path; each place
it does is called out, with what to change before real use.

Names used below, replace them with yours:

| Example | What it is |
| --- | --- |
| `launchpad.example.internal` | Portal, API and MCP server |
| `auth.example.internal` | authentik |
| `pg.example.internal` | PostgreSQL VM |
| `*.apps.example.internal` | Wildcard DNS for hosted apps, pointing at the cluster's ingress |
| `example-org/deployments` | Private GitHub repository Fleet watches |

## What you need

- An RKE2 cluster imported into (or running) Rancher Manager, with Fleet. One
  cluster can host both Launchpad and the apps.
- cert-manager on the cluster, and your internal CA certificate (`ca.crt`).
  Optionally trust-manager to hand the CA to hosted apps.
- A VM for PostgreSQL 19 (18 also works).
- authentik, reachable from the cluster.
- A GitHub account for the GitOps repository and, ideally, for building app images.
- On your workstation: `kubectl`, Helm 4, `cosign`, Docker with buildx, and
  Claude Code (or another MCP client).

Until the first release is published there is no chart in the OCI registry.
Install from a checkout of `main` and run the `main` images, as shown below.

## 1. PostgreSQL in a VM

Install PostgreSQL from the [PostgreSQL apt or yum repository](https://www.postgresql.org/download/),
then create a role and database. No extensions are needed.

```sh
sudo -u postgres psql <<'SQL'
CREATE ROLE launchpad LOGIN PASSWORD '<a long random password>';
CREATE DATABASE launchpad OWNER launchpad;
SQL
```

Serve TLS with a certificate from your CA for `pg.example.internal`
(`ssl = on`, `ssl_cert_file`, `ssl_key_file` in `postgresql.conf`), listen on
the VM's address (`listen_addresses`), and allow only TLS connections from the
cluster's node network in `pg_hba.conf`:

```
# TYPE    DATABASE   USER       ADDRESS          METHOD
hostssl   launchpad  launchpad  10.0.0.0/24      scram-sha-256
```

Back it up. A nightly `pg_dump -Fc launchpad` copied off the VM is enough for
a lab; take one before every Launchpad upgrade (see [upgrading.md](upgrading.md)).

## 2. Namespace, CA and secrets

```sh
kubectl create namespace launchpad
kubectl label namespace launchpad pod-security.kubernetes.io/enforce=restricted

# Your internal CA, trusted by the API, MCP server and gate worker.
kubectl -n launchpad create secret generic launchpad-ca --from-file=ca.crt=./ca.crt

kubectl -n launchpad create secret generic launchpad-database \
  --from-literal=uri='postgresql://launchpad:<password>@pg.example.internal:5432/launchpad?sslmode=verify-full'

kubectl -n launchpad create secret generic launchpad-secret-key \
  --from-literal=LAUNCHPAD_SECRET_KEY="$(openssl rand -base64 32)"

kubectl -n launchpad create secret generic launchpad-admin \
  --from-literal=LAUNCHPAD_ADMIN_PASSWORD='<14 or more characters>'
```

`sslmode=verify-full` checks the database certificate against the CA you just
stored, so nothing on the path can impersonate the database.

## 3. authentik

In authentik, create an **OAuth2/OpenID Provider** and an **Application** for it:

- Client type: confidential. Note the client ID and secret.
- Redirect URI (strict): `https://launchpad.example.internal/auth/callback`.
- Scopes: `openid`, `email`, `profile`. authentik's default `profile` mapping
  includes a `groups` claim, which Launchpad reads.
- Signing key: any certificate, so tokens are signed with RS256.

Create a group `launchpad-admins` and add yourself. Then:

```sh
kubectl -n launchpad create secret generic launchpad-oidc \
  --from-literal=OIDC_CLIENT_SECRET='<client secret>'
```

The issuer is `https://auth.example.internal/application/o/<application slug>/`.

## 4. GitOps repository

Create a private repository such as `example-org/deployments` with one commit
on `main` (a README is enough). Launchpad writes to it; Fleet reads it.

- **Launchpad's write access**, one of:

  - **A fine-grained token** (simplest for a homelab): *Contents: read and
    write* on that repository only. It belongs to your GitHub account and
    expires when you set it to, so put a reminder in your calendar.

    ```sh
    kubectl -n launchpad create secret generic launchpad-gitops --from-literal=token='<token>'
    ```

  - **A GitHub App** (recommended for organizations): not tied to a person,
    nothing long-lived to rotate. Launchpad signs in as the App and mints a
    one-hour token narrowed to the repository for each use.
    1. GitHub, Settings, Developer settings, GitHub Apps, **New GitHub App**.
       Any homepage URL; turn **Webhook** off. Repository permissions:
       **Contents: Read and write** (Metadata: Read-only is added for you).
       Where can it be installed: **Only on this account**.
    2. Note the **App ID**, then **Generate a private key** (a `.pem` file
       downloads).
    3. **Install App** on the account that owns the repository, choose **Only
       select repositories** and pick the GitOps repository. The installation
       ID is the number at the end of the page's URL
       (`.../settings/installations/<installation id>`).
    4. Store the key, then delete the downloaded file:

       ```sh
       kubectl -n launchpad create secret generic launchpad-gitops-app \
         --from-file=private-key.pem=./<app name>.<date>.private-key.pem
       ```

    Use `secrets.gitopsApp` and `gitops.githubApp` in the values below
    instead of `secrets.gitops`. If both are set, the App wins.

- **Fleet's credentials:** a second fine-grained token with *Contents: read*,
  stored where Fleet looks for it. With Launchpad and the apps on Rancher's own
  cluster, that is the `fleet-local` workspace:

  ```sh
  kubectl -n fleet-local create secret generic gitops-read --type kubernetes.io/basic-auth \
    --from-literal=username=git --from-literal=password='<read-only token>'
  ```

- **The root GitRepo**, which applies the per-environment GitRepos Launchpad
  commits under `fleet/gitrepos`:

  ```yaml
  # root-gitrepo.yaml
  apiVersion: fleet.cattle.io/v1alpha1
  kind: GitRepo
  metadata:
    name: launchpad-environments
    namespace: fleet-local
  spec:
    repo: https://github.com/example-org/deployments.git
    branch: main
    paths: [fleet/gitrepos]
    clientSecretName: gitops-read
  ```

  ```sh
  kubectl apply -f root-gitrepo.yaml
  ```

  `spec.repo` is the **GitOps (deployments) repository** Launchpad commits to,
  the one in `gitops.repository`, not the agentic-launchpad code repository
  and not your app's repository. Fleet finds nothing to apply in any other
  repository, so deploys "succeed" and nothing runs. The cluster's **Fleet**
  tab in Launchpad warns when no GitRepo watches the right repository and path.

Rancher registers its own cluster in Fleet as `local` in `fleet-local`, and
downstream clusters in `fleet-default`. If your apps run on a downstream
cluster instead, put the Secret and root GitRepo in `fleet-default` and leave
`gitops.fleetWorkspace` empty below.

**Several clusters, each with its own Rancher?** Then each one is `local` in
its own Fleet. Register each in Launchpad under a unique name (step 6) and pick
**Runs its own Rancher**. Its environments go to
`fleet/clusters/<name>/gitrepos`, so instead of the root GitRepo above, apply
the one the cluster's **Fleet** tab shows on that cluster (with the
`gitops-read` Secret in its `fleet-local`). You can mix both kinds: clusters
one Rancher manages keep using `fleet/gitrepos`. See
[deploy.md](deploy.md#one-rancher-or-one-per-cluster).

## 5. Values and install

```yaml
# homelab-values.yaml
appUrl: https://launchpad.example.internal

image:
  # A version is recommended (main also works, see Upgrading). Until the first release, use the newest main build's
  # version from the Images workflow summary or the package page, such as
  # 0.1.0-main.42; after it, remove this block to follow the chart's appVersion.
  tag: 0.1.0-main.42

trustedCA:
  secret: { name: launchpad-ca, key: ca.crt }

secrets:
  database: { name: launchpad-database, key: uri }
  secretKey: { name: launchpad-secret-key, key: LAUNCHPAD_SECRET_KEY }
  adminPassword: { name: launchpad-admin }
  oidc: { name: launchpad-oidc }
  gitops: { name: launchpad-gitops }          # with a token
  # gitopsApp: { name: launchpad-gitops-app }  # or with a GitHub App

auth:
  adminEmail: you@example.com
  adminGroup: launchpad-admins

oidc:
  issuer: https://auth.example.internal/application/o/launchpad/
  clientId: <client id>

gitops:
  repository: example-org/deployments
  fleetClientSecretName: gitops-read
  fleetWorkspace: fleet-local
  # With a GitHub App:
  # githubApp: { appId: "<app id>", installationId: "<installation id>" }

worker:
  verifierConfig:
    trust:
      # Keyless signatures from your GitHub Actions workflows (step 8).
      - kind: keyless
        # Builds from main only. To also trust release tags, end with
        # @refs/(heads/main|tags/v[0-9].*)$ and protect v* tags in the repository.
        identityRegexp: "^https://github\\.com/example-org/.+/\\.github/workflows/.+@refs/heads/main$"
        issuer: https://token.actions.githubusercontent.com
    scanner: trivy

ingress:
  className: traefik
  hosts: [launchpad.example.internal]
  annotations:
    cert-manager.io/cluster-issuer: internal-ca
  tls:
    - secretName: launchpad-tls
      hosts: [launchpad.example.internal]
```

The `internal-ca` ClusterIssuer is cert-manager's
[CA issuer](https://cert-manager.io/docs/configuration/ca/) backed by your CA
(or an intermediate). Then:

```sh
git clone https://github.com/23brewert/agentic-launchpad.git && cd agentic-launchpad
helm install launchpad ./deploy/helm/launchpad -n launchpad -f homelab-values.yaml
kubectl -n launchpad rollout status deployment/launchpad-api
```

Sign in at `https://launchpad.example.internal` through authentik. Keep the
local admin for break-glass access; it enrolls a TOTP authenticator on first use.

## 6. Register the cluster

In the portal, open **Admin > Clusters > Add a cluster** and pick RKE2 on
premises. Give it a unique name (for example `home-a`) and set the base domain
to `apps.example.internal`. Under **Which Rancher deploys to it?** pick **Runs
its own Rancher** when Rancher runs on this cluster: Launchpad then targets
`local` in `fleet-local` for you. Pick the central option only when another
Rancher imported the cluster, and give its name there. Apply the manifest the
wizard gives you, and the root GitRepo it shows if you have not yet. Paste your
`ca.crt` into **Private CA** so the agent trusts Launchpad's certificate; the
manifest then carries it as the `launchpad-ca` ConfigMap. The page turns green
when the agent's first report arrives.

Set **Ingress controller namespace** to where your ingress controller runs:
`kube-system` for RKE2's bundled Traefik, or for example `traefik` when you
installed Traefik in its own namespace. Each environment's network policy lets
traffic in from that namespace only, so with the wrong one the app URL times
out. If Rancher Monitoring scrapes your apps, add `cattle-monitoring-system`
under **Monitoring namespaces** on the cluster's **Network** tab. Both can be
changed there later and apply on the next deploy.

Give hosted apps the CA too, so services that set `trustCA: true` in
`launchpad.yaml` can call your internal hosts. With trust-manager installed,
apply [`deploy/trust/ca-bundle.yaml`](../deploy/trust/ca-bundle.yaml) after
creating its source Secret; without it, create the `launchpad-ca-bundle`
ConfigMap in each project namespace. See [deploy.md](deploy.md#private-ca-for-hosted-apps).

## 6b. Connect the integrations

Follow [integrations.md](integrations.md) on the cluster, at least sections 1
to 3 (catalog operators, catalog images, cert-manager with your internal CA in
`tls.clusterIssuer`). For a homelab, also add section 4 (Cilium, Hubble and
Tetragon: RKE2 with `cni: cilium`), section 5 (OpenCost with your own prices)
and section 8 (a Slack, Teams or email channel). Each section ends with a
check.

## 7. Org setup and gates

Create a team and a project in the portal (or let the agent do it through the
MCP server). Then adjust two things for the lab:

**Allowed base images.** Every image must declare an allowed base. Under
**Admin > Images and mirrors**, add the bases your apps use, for example
`docker.io/library/node` with tags `26*`, or `cgr.dev/chainguard/*`.

**Thresholds.** The recommended company thresholds require a signature, an
SBOM, an allowed base and a CI attestation of `quality.tests_failed` (see
[Attach test results](gates.md#attach-test-results)); without the attestation
dev only warns and test and later fail. For a lab, keep the first three and require test results only from stage
up by saving a company layer (an org admin, `threshold.manage`):

```sh
curl -X PUT https://launchpad.example.internal/api/v1/org-units/<company id>/thresholds \
  -H "content-type: application/json" -b "lp_session=<value from your browser session>" -d @- <<'JSON'
{ "layer": {
  "security.signature_required":        { "value": 1, "direction": "min", "overridable": false },
  "security.sbom_required":             { "value": 1, "direction": "min", "overridable": false },
  "security.base_image_allowlisted":    { "value": 1, "direction": "min", "overridable": false },
  "security.provenance_required@stage": { "value": 1, "direction": "min", "overridable": false },
  "security.provenance_required@prod":  { "value": 1, "direction": "min", "overridable": false },
  "security.ci_build_required@stage":   { "value": 1, "direction": "min", "overridable": false },
  "security.ci_build_required@prod":    { "value": 1, "direction": "min", "overridable": false },
  "security.vulns.fixable_critical":    { "value": 0, "direction": "max", "overridable": true },
  "security.vulns.critical@prod":       { "value": 0, "direction": "max", "overridable": false },
  "quality.tests_failed@stage":         { "value": 0, "direction": "max", "overridable": false },
  "quality.tests_failed@prod":          { "value": 0, "direction": "max", "overridable": false },
  "quality.semver_tag":                 { "value": 1, "direction": "min", "overridable": true },
  "quality.semver_tag@stage":           { "value": 2, "direction": "min", "overridable": false },
  "quality.semver_tag@prod":            { "value": 2, "direction": "min", "overridable": false }
} }
JSON
```

The company id is in `GET /api/v1/org-units`. Before real use, go back to the
recommended layer ([gates.md](gates.md#thresholds)).

## 8. Build images the gates accept

Launchpad never builds; it verifies. The shortest path that passes the gates
is a GitHub Actions workflow in the app's repository that builds, pushes to
ghcr.io, signs keyless with cosign and attests a CycloneDX SBOM. The trust
entry in step 5 accepts exactly those signatures. Ask the agent to write the
workflow: the `containerize-app` and `ship-a-release` skills describe it.

The Dockerfile records its base for the allowlist:

```dockerfile
LABEL org.opencontainers.image.base.name="docker.io/library/node:26-alpine"
```

Tag images with a semantic version such as `0.1.0`. If the image is private,
give the gate worker and the cluster pull access to the registry.

Building on your workstation also works for dev and test: sign with your own
identity (`cosign sign` opens a browser) and add a keyless trust entry for your
e-mail address and its issuer. Keyless signing records that identity in the
public Sigstore transparency log; use a key pair instead if that matters to you.

## 9. Connect the agent and ship

```sh
claude mcp add --transport http launchpad https://launchpad.example.internal/mcp
```

The first call opens a browser to approve the agent with your authentik
sign-in. If your workstation does not trust the internal CA, run Claude Code
with `NODE_EXTRA_CA_CERTS=/path/to/ca.crt`.

Then ask for something like: *"Onboard this repo to Launchpad as project
`hello`, then ship it to dev."* The agent checks compliance, writes
`launchpad.yaml`, registers the image, reads the gate, promotes to dev and
deploys. Fleet applies the commit within a minute or so, and the app answers at
`https://<service>-hello-dev.apps.example.internal`.

## Upgrading

Install and upgrade by version. `image.tag: main` also works (pulled on every
pod start), but pods can then drift between builds and a rollback has nothing
to return to, so pin a version once you run more than one environment. Until
the first release, every build from main has a version such as
`0.1.0-main.42`, listed in the Images workflow summary and on each package
page. Back up the database, then from your checkout:

```sh
VALUES=homelab-values.yaml deploy/helm/update-launchpad.sh               # newest main build
VALUES=homelab-values.yaml deploy/helm/update-launchpad.sh 0.1.0-main.42 # or a specific one
```

The script pulls the checkout, checks that every Launchpad image has that
version, runs `helm upgrade` with `image.tag` set to it and waits for the API.
Each main build also publishes the chart under the same version, so without a
checkout:

```sh
helm upgrade launchpad oci://ghcr.io/23brewert/agentic-launchpad/charts/launchpad \
  --version 0.1.0-main.42 -n launchpad -f homelab-values.yaml
```

That chart defaults to its own build's images, so `image.tag` can come out of
your values. Then upgrade the cluster agents (Admin > Clusters shows which are
behind). [upgrading.md](upgrading.md) has the full procedure and rollback.

## When something is stuck

[troubleshooting.md](troubleshooting.md) covers network policy drops, HTTPS,
GitOps 403, image pulls, Vault, MetalLB and OpenCost in more depth.

| Symptom | Look at |
| --- | --- |
| API restarts with a TLS error to the database or IdP | `trustedCA` points at the right Secret and the bundle has the issuing CA |
| Sign-in loops back to the login page | Redirect URI and issuer (trailing slash) match exactly |
| Gate fails `security.base_image_allowlisted` | The label or annotation is present and matches an allowlist rule |
| Gate fails `security.signature_required` | The trust entry's identity regex matches the workflow and branch that signed |
| Deploy succeeds but nothing runs | The root GitRepo in Rancher's Continuous Delivery view, and that the cluster name matches Fleet's |
| Agent logs `x509: certificate signed by unknown authority` | The `launchpad-ca` ConfigMap in `launchpad-system` holds the CA that issued Launchpad's certificate; restart the agent after creating it |
| App cannot reach an internal host | `trustCA: true` on the service and the `launchpad-ca-bundle` ConfigMap in its namespace |
