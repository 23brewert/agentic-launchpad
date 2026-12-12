# Upgrading Launchpad

How to move a running Launchpad to a newer release, how to roll back, and the
rules every change follows so that upgrades stay safe. The same procedure
applies whether you install with Helm, Terraform or Harness.

## The short version

1. Read the [upgrade notes](#upgrade-notes) for every release between yours
   and the target.
2. Back up the database.
3. Verify the new chart and images.
4. Upgrade the control plane.
5. Check it, then upgrade the cluster agents.

## Choosing a version

Releases come from three channels (see [release-process.md](release-process.md)):

| Channel | Tags | Use for |
| --- | --- | --- |
| `stable` | `vX.Y.Z` | Production |
| `rc` | `vX.Y.Z-rc.N` | Staging, release testing |
| `preview` | `vX.Y.Z-preview.N` | Early testing only |

Upgrade one minor version at a time (0.3 to 0.4, then 0.4 to 0.5). Patch
releases within a minor can be skipped. Each minor release is tested against
the database schema and cluster agents of the minor before it, and only that
one.

Find your running version on **Admin > Clusters** (the page names Launchpad's
version) or with `helm -n launchpad list` (chart and app version).

## Before you upgrade

**Back up PostgreSQL.** Migrations only move forward, so the backup is how you
go back.

```sh
# CloudNativePG: an on-demand backup to the cluster's configured object store
kubectl -n launchpad apply -f - <<'YAML'
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata:
  name: before-upgrade-0-4-0
spec:
  cluster:
    name: launchpad-db
YAML
kubectl -n launchpad wait backup/before-upgrade-0-4-0 --for=jsonpath='{.status.phase}'=completed --timeout=30m
```

On managed databases take a snapshot instead: `aws rds create-db-snapshot`,
`az postgres flexible-server backup create`, or
`gcloud sql backups create`.

**Verify the release.** Check the chart and every image you will run (see
[supply-chain.md](supply-chain.md#verifying-launchpad-images)):

```sh
VERSION=0.4.0
REPO=ghcr.io/23brewert/agentic-launchpad
ISSUER=https://token.actions.githubusercontent.com
IDENTITY='^https://github\.com/23brewert/agentic-launchpad/\.github/workflows/.+@refs/heads/(preview|rc|stable)$'
for ref in charts/launchpad api gate-worker mcp-server web cluster-agent; do
  cosign verify "$REPO/$ref:$VERSION" --certificate-oidc-issuer "$ISSUER" \
    --certificate-identity-regexp "$IDENTITY" > /dev/null && echo "ok $ref"
done
```

**Check your values.** Compare your values file with the new chart's
`values.yaml` (`helm show values oci://ghcr.io/23brewert/agentic-launchpad/charts/launchpad --version 0.4.0`).
New settings have safe defaults; renamed or removed ones are listed in the
upgrade notes.

## Upgrade the control plane

### Helm

```sh
helm upgrade launchpad oci://ghcr.io/23brewert/agentic-launchpad/charts/launchpad \
  --version 0.4.0 --namespace launchpad -f launchpad-values.yaml --wait --timeout 10m
kubectl -n launchpad rollout status deployment/launchpad-api
```

If you pin images by digest (`<component>.image.digest`), update the digests
to the new release's at the same time.

### Terraform

Check out the new release tag (or bump `?ref=` on the module source), set
`image_tag` if you pin it, then:

```sh
terraform plan    # expect only the Launchpad release and chart versions to change
terraform apply
```

Provider and third-party chart bumps (Traefik, cert-manager) ship in their own
releases and are called out in the upgrade notes.

### Harness

Run the **Deploy Agentic Launchpad** pipeline with the new version, staging
first. It verifies signatures, waits for production approval, upgrades with
Helm and rolls back on its own if the smoke test fails (see
[harness.md](harness.md)).

### What happens during the upgrade

1. The first new API pod takes a PostgreSQL advisory lock and applies any new
   migrations. Other new pods and the gate worker wait on the lock.
2. Old API pods keep serving while new ones start. Migrations are written so
   the previous release keeps working on the new schema (see
   [Database migrations](#database-migrations)).
3. The rollout finishes when the new pods pass readiness. The gate worker
   picks up queued work where the old one left it.

## Check the upgrade

- `curl -fsS https://launchpad.example.com/api/v1/branding` answers.
- Sign in to the portal; **Admin > Clusters** shows every cluster reporting.
- Register or re-verify an image and watch its gate evaluation finish.
- `kubectl -n launchpad logs deploy/launchpad-api | grep -i migrat` shows the
  migrations that ran.

## Upgrade the cluster agents

Upgrade agents after the control plane, never before.

### From the Clusters page

Open **Admin > Clusters**, pick a cluster and its **Agent** tab, and choose
**Upgrade to** the version Launchpad runs. Then:

1. The gate worker runs `cosign verify` on the agent image and refuses it
   unless Launchpad's own release workflows signed it (set
   `worker.agentSigner` in the chart, or `LAUNCHPAD_AGENT_SIGNER_IDENTITY` and
   `LAUNCHPAD_AGENT_SIGNER_ISSUER`, for your own builds). It pins the digest
   that verified.
2. The agent picks the upgrade up, checks the digest, that the repository is
   the one it runs from (or listed in `LAUNCHPAD_UPGRADE_REPOSITORIES`) and
   that the version is newer, and patches its own Deployment to that digest.
3. Kubernetes starts the new pod before stopping the old one. The tab shows
   the upgrade as rolled out once the agent reports the new version.

Launchpad only offers its own version, so an agent never runs ahead of the
control plane, and never downgrades. Agents pull from
`ghcr.io/23brewert/agentic-launchpad/cluster-agent` unless you set
`clusterAgent.imageRepository` (`LAUNCHPAD_AGENT_IMAGE_REPOSITORY`) to a
mirror; copy the signatures with the images (`cosign copy`).

The agent may patch only its own Deployment, through the
`launchpad-cluster-agent-upgrade` Role in `deploy/cluster-agent/rbac.yaml`.
Delete that Role, or set `LAUNCHPAD_SELF_UPGRADE=off` on the agent, to upgrade
by hand only. Upgrades are audited as `cluster.agent_upgrade`.

### By hand

Agents from before this feature cannot upgrade themselves. Re-apply the agent
manifest from **Admin > Clusters** (or bump the image tag in
`deploy/cluster-agent/agent.yaml`) on each workload cluster, then re-apply
`rbac.yaml` from the same version:

```sh
kubectl -n launchpad-system set image deployment/cluster-agent \
  agent=ghcr.io/23brewert/agentic-launchpad/cluster-agent:0.4.0
kubectl apply -f deploy/cluster-agent/rbac.yaml
```

### Version compatibility

| Cluster agent | Control plane | Result |
| --- | --- | --- |
| Same minor | X.Y | Supported |
| One minor behind | X.Y | Supported. Upgrade the agent soon. |
| Two or more minors behind, or an older major | X.Y | Outdated. Reports are still accepted, the Clusters page shows **Upgrade the agent** and the agent logs a warning. |
| Newer than the control plane | X.Y | Not supported. The Clusters page shows **Newer than Launchpad**; upgrade the control plane. |

The control plane checks this on every report (`agentCompatibility` in
`@launchpad/core`) and answers with `agent.compatibility`. Development builds
(`dev`) are not checked; builds from `main` are versioned `X.Y.Z-main.<run>` and
are checked like `X.Y.Z`.

## Rolling back

**The application, same schema.** If the new release misbehaves and its notes
say it has no migrations:

```sh
helm -n launchpad history launchpad
helm -n launchpad rollback launchpad <previous revision> --wait
```

**The application, after migrations ran.** Migrations add and never remove, so
the previous minor release runs on the new schema. Roll back with Helm as
above. Do not try to undo migrations by hand.

**The database.** Only if data is damaged: scale the API, MCP server and gate
worker to zero, restore the backup you took before the upgrade (CloudNativePG
recovery into a new cluster, or a managed snapshot restore), point the
`launchpad-database` Secret at it, and roll back the release.

## Database migrations

Rules every migration follows, checked by `packages/db/src/migrations.test.ts`
in CI:

- **Expand, then contract.** Add tables, columns (nullable or with a default)
  and indexes freely. Removing or reshaping happens in two releases: release N
  stops using the old column and writes both; release N+1 drops it.
- **Never** in a single release: `DROP TABLE`, `DROP COLUMN`, `RENAME`, column
  type changes, `SET NOT NULL`, required columns without a default, or
  deleting data.
- Never edit a migration that has been merged; journal order and timestamps
  only increase.
- When a breaking migration is unavoidable, the file carries
  `-- launchpad: breaking-migration-approved: <reason>` and the release gets an
  upgrade note that says the previous release cannot run on the new schema and
  rollback means restoring the backup.

## Change and release procedure

Every change to Launchpad follows this; the pull request template asks for it.

1. **Migrations** follow the rules above.
2. **API and MCP tools** only add: new fields are optional, nothing is
   removed or renamed without a deprecation in one minor release and removal
   in a later one.
3. **Cluster agent reports** stay readable by the previous control plane
   minor: new report fields are optional, and the control plane accepts
   reports from agents one minor behind.
4. **Chart values** keep working: renamed values are read under both names
   for one minor release.
5. **Upgrade notes**: any change an operator has to act on (new required
   setting, removed value, breaking migration, new prerequisite) gets a line
   under [Unreleased](#unreleased) below in the same pull request.
6. **Versions**: a release bumps `package.json`, `deploy/helm/launchpad/Chart.yaml`
   (`version` and `appVersion`) and `LAUNCHPAD_VERSION` in
   `packages/core/src/version.ts` together; tests fail if they differ.
7. **Release**: before promoting to `rc` or `stable`, move the Unreleased
   notes under the new version, then follow
   [release-process.md](release-process.md).

## Upgrade notes

Newest first. Each entry lists what operators must do; releases with no entry
need nothing beyond this guide.

### Unreleased

- **Project slugs.** New projects need a slug of 2 to 30 characters that starts
  with a letter, the same rule as `metadata.name` in launchpad.yaml, which must
  equal it. Existing projects keep their slugs. The MCP server now answers 429
  or 503 (with `Retry-After`) when the API rate-limits or fails, instead of
  401, and the portal keeps you signed in and retries.
- **Placement by cost and traits.** Migration 0025 adds `clusters.cost_rates`
  and `clusters.traits` (both nullable). Nothing changes until an admin sets
  prices or traits under **Admin > Clusters > Prices and traits**. Placement
  check answers gain `monthlyCost`, `traits`, `missingTraits`, `recommended`
  and `cheaper`; launchpad.yaml gains `placement.requires`, and deploys to a
  cluster without the required traits are refused with
  `cluster_traits_missing`. New MCP tool `place_environment`. See
  [capacity.md](capacity.md#placement-by-cost-and-traits).
- **GitLab and Bitbucket source checks.** The source repository check now reads
  repositories on GitLab (gitlab.com or `sourceCheck.gitlabUrl`) and Bitbucket
  (bitbucket.org or a Data Center at `sourceCheck.bitbucketUrl`) as well as
  GitHub. Projects on those hosts that were recorded as `unsupported_host` are
  checked the next time someone presses **Check again** or changes the
  repository. Without `secrets.sourceGitlabToken` or
  `secrets.sourceBitbucketToken` the check is anonymous, so private
  repositories show as `not_found`: in `require` mode, add the token before
  upgrading. See [private-repositories.md](private-repositories.md#gitlab-and-bitbucket).
- **Canary and blue-green releases.** New launchpad.yaml field
  `services[].rollout` renders an Argo Rollouts `Rollout` instead of a
  Deployment. Nothing changes for files without it. Install Argo Rollouts
  (chart 2.44.0) on clusters whose apps use it. Re-apply
  `deploy/cluster-agent/rbac.yaml` when you upgrade the cluster agents: they
  now list and patch `rollouts.argoproj.io` to report each release and carry
  out promote and abort. New API route
  `POST /api/v1/projects/:id/environments/:env/rollouts/:service/:action` and
  MCP tool `control_rollout`; agent status reports gain `services[].rollout`.
  See [deploy.md](deploy.md#canary-and-blue-green-releases).
- **Workload shapes.** launchpad.yaml gains `services[].sidecars`,
  `services[].initContainers`, `services[].ports` (TCP and UDP, optionally
  `public` through a LoadBalancer), `services[].ingress.stripPath`, top-level
  `jobs` (CronJobs), and `dependencies[].shareWith` / `dependencies[].from`
  for sharing a PostgreSQL between projects. Existing files render as before.
  Migration 0024 adds `clusters.load_balancers` (default false); turn it on per
  cluster on the **Network** tab before apps can use public ports. Upgrade the
  cluster agents before any project uses `shareWith`: older agents create the
  password secret without the type and label CloudNativePG needs. See
  [deploy.md](deploy.md#sidecars-and-init-containers).
- **SCIM provisioning, spend caps.** Migration 0023 adds `scim_tokens`,
  `scim_groups` and `scim_group_members`, the users columns `scim_managed`,
  `external_id`, `scim_user_name` and `scim_groups`, `budgets.hard_cap`
  (default false) and `environments.estimated_monthly_cost`. Nothing changes
  until you create a SCIM token or tick **Hard cap** on a budget. New chart
  value `auth.scimRequired` (env `LAUNCHPAD_SCIM_REQUIRED`, default false):
  turn it on only after your IdP's first full sync, or OIDC sign-in is refused
  for everyone not yet provisioned. Route `/scim/v2` on your ingress to the API
  if you front Launchpad with your own ingress rules. See [scim.md](scim.md)
  and [costs.md](costs.md#hard-caps).
- **Deploy estimates.** Every deploy answer now carries `costEstimate`; new MCP
  tool `estimate_cost`. Set your own prices under **Spend > Estimate rates**,
  or estimates use OpenCost's default on-demand prices.
- **Per-service network rules.** New launchpad.yaml field `services[].network`
  (`from`, `egress` with `cidr` or `host`). Environments that do not use
  `from` render the same policies as before. `host` rules need Cilium.
- **Database backups.** New chart values under `backup` (off by default): a
  nightly `pg_dump` CronJob with retention and optional upload to S3. See
  [backup-restore.md](backup-restore.md) and the restore script
  `deploy/helm/restore-launchpad-db.sh`.
- **Private registry credentials.** Migration 0022 adds the
  `registry_credentials` table and the `projects.repo_access` column. Admins
  add credentials under **Admin > Secret stores > Private registries**; deploys
  render a pull secret (ExternalSecret `registry-<name>`) and
  `imagePullSecrets` for services whose image a credential covers. A deploy is
  refused with `registry_credential_unavailable` when the credential's store is
  not available to the project in that environment. Nothing changes until you
  add a credential. New chart value `worker.registryAuth.secretName` lets the
  gate worker read private images; if you patched the worker Deployment by hand
  to mount registry credentials, move to this value, since `helm upgrade`
  removes the patch. See [private-repositories.md](private-repositories.md).
- **Source repository check.** New chart values `sourceCheck.mode` (default
  `warn`), `sourceCheck.apiUrl`, `sourceCheck.githubAppInstallationId` and
  `secrets.sourceToken` (env `LAUNCHPAD_SOURCE_CHECK`,
  `LAUNCHPAD_SOURCE_GITHUB_API_URL`, `LAUNCHPAD_SOURCE_GITHUB_APP_INSTALLATION_ID`,
  `LAUNCHPAD_SOURCE_GITHUB_TOKEN(_FILE)`). In `warn` mode the API calls the
  GitHub API on project create, so it needs egress to it; set `off` on
  air-gapped installs. Existing projects show **Not checked** until someone
  uses **Check again**. New action `project.repository` (platform admins, org
  unit admins, project maintainers; people only) guards
  `PUT /api/v1/projects/:id/repository`. New MCP tool `check_repo_access`;
  agents already connected must reconnect to see it.

- **Company context for agents.** Migration 0021 adds the `context_documents`
  and `context_document_versions` tables. Admins write design guidelines,
  security rules and style guides under **Govern > Company context**, at the
  company, an org unit or a project; agents read them with the new MCP tools
  `list_company_context` and `get_context_document`. New action
  `context.manage` (platform and security admins, org unit admins, project
  maintainers; people only). Agents already connected must reconnect the MCP
  server to see the new tools. See [company-context.md](company-context.md).
- **Troubleshooting and Cilium migration pages.** New
  [troubleshooting.md](troubleshooting.md), and
  [cilium-migration.md](cilium-migration.md) for moving an existing RKE2
  cluster from Canal to Cilium (risky, not recommended).
- **Connection map tells fixed policies apart.** Cluster agents now report when
  each connection was last dropped and last allowed. Drops that stopped after a
  policy change are shown as stopped instead of denied. Upgrade the agents to
  get this; older agents keep the previous behavior.
- **HTTPS per cluster, with a redirect.** Each cluster's **Network** tab now
  sets HTTPS for its environments: the install default, a cert-manager issuer
  of its own (ClusterIssuer or Issuer), or plain HTTP, and whether plain HTTP
  redirects to HTTPS (Traefik and ingress-nginx). New chart values
  `tls.issuerKind` (default `ClusterIssuer`) and `tls.redirect` (default
  `false`) go with `tls.clusterIssuer` (env `LAUNCHPAD_TLS_ISSUER_KIND` and
  `LAUNCHPAD_TLS_REDIRECT`). Nothing changes until you set them; redeploy each
  environment afterwards. On a Traefik class, the redirect renders a Traefik
  `Middleware`, so the cluster needs Traefik's CRDs (RKE2's bundled Traefik
  has them). Migration 0020 adds `clusters.tls`.

- **Ingress class check.** A deploy with an exposed service is now refused
  with `ingress_class_missing` when the cluster's agent reports IngressClasses
  and none matches the cluster's class (or none is the default when the class
  is empty). Set the class on the cluster's **Network** tab. Agents need the
  new `ingressclasses` list permission in `deploy/cluster-agent/rbac.yaml` to
  report classes; until you re-apply it the check is skipped.

- **Pod problems and Fleet sync in get_environments.** Agents from this
  release report `podProblem` on services and dependencies that are not ready
  (unschedulable, image pull, crash loop, failing health check) and the commit
  each Fleet GitRepo fetched. `get_environments` adds `gitops.state` (`synced`,
  `pending`, `error`, `missing`, `unknown` or `not_deployed`) and the deploy
  answer adds `applied: pending`. Upgrade the agents to get them.

- **Notification channels check their secret key on save.** Creating or
  editing a channel whose secret key is not in the mounted channel secrets
  (`secrets.channels.name`) is refused with `secret_key_missing`, and delivery
  errors no longer repeat the key. If a channel's key field holds a secret
  value instead of a key name, put the value in the Secret, rotate it if it was
  real, and recreate the channel with the key name.

- **launchpad.yaml reference generated from the schema.** `get_config_reference`
  and the new [launchpad-yaml.md](launchpad-yaml.md) list every field with its
  type, default, allowed values and an example, plus what the platform sets
  instead (HTTPS, hosts, namespaces, ingress class). `validate_config` answers
  keys such as `tls` with that explanation. New optional field
  `services[].healthCheck.livenessPath`. `get_policy` adds `routing.clusters`.

- **Helm values reference.** [helm-values.md](helm-values.md) lists every chart
  value with its default and meaning, generated from `values.yaml`, and
  [first-cluster.md](first-cluster.md) is a checklist for each workload cluster.

- **Ingress controller and monitoring namespaces per cluster.** Environments
  used to let in only an ingress controller in `kube-system`, so a Traefik or
  ingress-nginx in its own namespace timed out, and Prometheus could not
  scrape exporters. Set both on each cluster's new **Network** tab, then
  redeploy its environments. Hand-made policies such as `allow-traefik` can be
  deleted afterwards. Migration 0019 adds `clusters.ingress_namespaces` and
  `clusters.monitoring_namespaces`.

- **Version alerts clear on their own.** Agent version and component version
  alerts (such as Tetragon below its supported minimum) now resolve at the next
  evaluation after the agent reports a supported version, instead of after ten
  quiet minutes. Components are reported every five minutes.

- **Fleet tab checks the root GitRepo.** Agents on Rancher's own cluster report
  its Fleet GitRepos, and each cluster's **Fleet** tab warns when none watches
  the cluster's folder in the GitOps repository, or when one points at another
  repository (such as the code repository), another folder or another branch.
  Re-apply `deploy/cluster-agent/rbac.yaml`, which adds `list` on
  `gitrepos.fleet.cattle.io`.

- **Deploys check for operators.** Upgraded agents report the APIs their
  cluster serves, and a deploy that needs a missing operator (CloudNativePG,
  the Redis operator, the MinIO operator or External Secrets) is refused with
  `operators_missing` and the install commands, instead of committing a bundle
  that never starts. The Components tab of each cluster lists the operators.
  Nothing to do; clusters whose agents do not report APIs yet skip the check.

- **Upgrade cluster agents from the Clusters page.** A cluster's new **Agent**
  tab upgrades its agent to the control plane's version after the gate worker
  verifies the image signature. Upgrade each agent by hand once more to this
  version and re-apply `deploy/cluster-agent/rbac.yaml`, which adds the
  `launchpad-cluster-agent-upgrade` Role (patch on its own Deployment only).
  New chart values `clusterAgent.imageRepository` and `worker.agentSigner`.
  See [Upgrade the cluster agents](#upgrade-the-cluster-agents).

- **Deployment runs.** Every deploy is now a run with steps, from validation
  to the services being ready, on the new **Deployments** page and the project
  page, with abort, retry and roll back. The deploy answer adds `runId`, and
  `unchanged` plus `note` when nothing changed. New MCP tools:
  `list_deployments`, `get_deployment`, `abort_deployment`, `retry_deployment`
  and `rollback_deployment`. Nothing to do; deploys made before the upgrade
  have no run. See [deploy.md](deploy.md#deployment-runs).

- **Pod logs and events.** People with the new `project.logs` permission
  (maintainers, developers, security admins) and the agents acting for them
  can read an environment's pod logs and events: the **Logs** button on the
  project page and the `get_logs` MCP tool. The cluster agent reads them, so
  upgrade the agents and re-apply `deploy/cluster-agent/rbac.yaml`, which adds
  `get` on `pods/log` and `list` on `events`. Migration 0018 adds the
  `agent_requests` and `deployment_runs` tables. Set `LAUNCHPAD_LOGS=off` on an agent to keep a
  cluster's logs out of Launchpad. See [logs.md](logs.md).
- **Redis starts in restricted namespaces.** Launchpad namespaces enforce the
  restricted Pod Security Standard, and the Redis and Sentinel pods the
  operator created did not meet it, so the StatefulSet never made a pod and
  apps got "connection refused". Redis and RedisReplication now set a
  restricted security context. Redeploy each environment that uses a `redis`
  dependency.
- **Configurable environments.** dev, test, stage and prod are now company
  defaults that a platform admin can rename, extend (for example `qa`, `sit`
  and `uat`), reorder or trim under Admin > Environments. Each project picks
  any number of them, several on one level if it likes, and images promote
  through them in the company's order. Migration 0017 adds nullable
  `environments.name` and `environments.position`, `image_evaluations.environment`
  and `promotions.from_environment` / `to_environment`, a unique index on
  project and name, and swaps the unique index on project and level for a
  plain one (a `DROP INDEX`, which only loosens a rule). Existing projects
  keep all four environments, their namespaces, GitOps paths, hosts and
  secret prefixes, so nothing changes until an admin edits the list. API
  inputs that took a level (`dev`) also accept an environment name (`uat`);
  project responses add `name` and `label` to each environment, image
  responses add `currentEnvironment`, and promotions add `fromEnvironment`
  and `toEnvironment`. See [environments.md](environments.md).
- **Agents see the trusted signers.** The chart copies
  `worker.verifierConfig.trust` into `LAUNCHPAD_SIGNING_TRUST`, and
  `get_policy` shows it under `signing.trusted`, with how allowlist entries
  match. A failed signature check now lists the trusted signers, and a
  missing metrics attestation says when the cause is the signature. The
  `ship-a-release` CI template builds from `main` only; trusting release tags
  is a change to your `identityRegexp` (see install.md).
- **Clearer deploy and verification answers.** A GitOps token that cannot
  write the repository now answers `gitops_permission_denied` naming the
  repository and the permission, instead of a raw GitHub error under
  `gitops_failed`. `get_image` adds `verification` (queue position, last worker
  activity, `workerSilent`) while an evaluation is pending.

- **Tetragon version misread.** The cluster agent read Tetragon's version
  from the first container of its DaemonSet, which is the Hubble
  `export-stdout` helper (v1.1.0), so Components and alerts said Tetragon was
  older than 1.4.0 on current installs. The agent now reads the container
  named like the component. The alert never blocked `helm upgrade`; it clears
  once the cluster agents run this release.

- **`image.tag: main` works again, with a warning.** For a short while the
  chart refused `main` and `latest`. Both install again, with
  `imagePullPolicy: Always` so a pod restart picks up the newest build, and
  Helm's notes warn that pods can drift between builds. Versions stay the
  recommended path: set `image.tag` to a main build such as `0.1.0-main.42`
  (the Images workflow summary lists them), or run
  `deploy/helm/update-launchpad.sh`, which picks the newest main build, checks
  that every image has it and upgrades. Leaving `image.tag` empty uses the
  chart's appVersion, which from a git checkout is the next release (`0.1.0`)
  and has no images until that release is cut; the chart published with each
  main build (`oci://ghcr.io/23brewert/agentic-launchpad/charts/launchpad`,
  version `X.Y.Z-main.N`) defaults to its own images instead.

- **Catalog services work without setup.** Redis dependencies used to fail
  with `render_failed` unless the chart's `catalogImages` named an image, and
  allowing `docker.io/library/redis` in the image allowlist did not help (the
  Redis operator cannot run that image). Launchpad now ships the images the
  operators are built for (Redis and Sentinel from the Redis operator,
  PostgreSQL 16 to 18 from CloudNativePG), shown under **Admin > Images and
  mirrors > Catalog service images**, where platform admins can replace any
  of them. Chart `catalogImages` entries still apply and win over the built-in
  ones. `validate_config` and `check_compliance` now report a dependency the
  org cannot run as an error (`catalog_image_missing`), and
  `get_service_catalog` shows each kind's availability. Nodes that cannot
  reach `quay.io` or `ghcr.io` need a mirror in RKE2 `registries.yaml` or
  replacement images; see [integrations.md](integrations.md#2-catalog-images).
- **Environment TLS issuer.** New chart value `tls.clusterIssuer` (env
  `LAUNCHPAD_TLS_CLUSTER_ISSUER`) names the cert-manager ClusterIssuer for
  environment ingresses. It was never wired before, so environments were
  served over plain HTTP; set it to get TLS on the next deploy.
- **Test results warn in dev.** A missing CI metrics attestation (for example
  `quality.tests_failed`) is now a warning in dev and still fails from test
  up, and the message names the predicate and JSON to attach (see
  [gates.md](gates.md#attach-test-results)).
- **Agent experience.** `validate_config` returns each service's resolved
  ingress host and URL pattern and warns when a sub-path service has no `/`
  service on its host. `services[].build` (context and Dockerfile) is
  accepted and lets `check_compliance` pair each service with its Dockerfile;
  `.dockerignore` is checked per build context. `create_project` accepts SSH
  remotes and stores them as HTTPS. New MCP tool `get_server_info`, and
  `whoami` includes the server version. The MCP image takes a `VERSION` build
  argument like the API.

- **Version tags are required.** Every Launchpad image now has a version:
  builds from `main` are `X.Y.Z-main.<run>`, releases `X.Y.Z`. Install by
  version (the Images workflow summary lists each build's tags); `main` and
  `latest` still work, see the note above. The agent manifest pins a
  version, and the add-cluster wizard defaults to the agent matching the
  server. For hosted apps, `register_image` now needs a semantic version tag
  with the digest (`repo:1.4.2@sha256:...`); `latest` or `main` may be extra
  tags on the image but are never registered. The `quality.semver_tag` gate is
  required in every tier by default (it warned in dev and test before): images
  already admitted keep their verdicts, and saved company thresholds that set
  it lower still apply. Deployed images now show the tag with the digest, so
  each environment rolls its pods once on the next deploy.
- **Service URLs in every pod.** Deployed services now get
  `LAUNCHPAD_<NAME>_URL` and `LAUNCHPAD_<NAME>_PUBLIC_URL` for each service of
  their app, so each environment rolls its pods once on its next deploy. An
  app that sets one of those names itself is refused, and two services may no
  longer claim the same ingress host and path (one of them never received
  traffic); check apps with
  `validate_config` before upgrading. `services[].port` is now optional, for
  background workers.
- **Cluster agent trusts a private CA.** When Launchpad is served with a
  certificate from an internal CA, the agent failed every report with
  `x509: certificate signed by unknown authority`. The agent now trusts PEM
  certificates in `/etc/launchpad/ca` (env `LAUNCHPAD_CA_DIR`) on top of the
  system roots, and the agent manifest mounts the optional ConfigMap
  `launchpad-ca` there. Re-apply the agent manifest (or add the volume), then
  create the ConfigMap in `launchpad-system`; the add-cluster wizard can
  include it. If you set `SSL_CERT_DIR=/etc/ssl/certs:/etc/launchpad/ca` as a
  workaround, it keeps working and can be removed. See
  [deploy.md](deploy.md#private-ca-for-the-cluster-agent).
- **Security hardening, on by default.** API responses now send security
  headers (CSP, frame denial, HSTS when `auth.cookieSecure` is true). Browser
  writes from another site are refused. Each person gets an API limit of 600
  requests a minute (`auth.rateLimitPerMinute`, env
  `LAUNCHPAD_RATE_LIMIT_PER_MINUTE`, 0 turns it off), and sessions end after 60
  idle minutes (`auth.sessionIdleMinutes`, env `LAUNCHPAD_SESSION_IDLE_MINUTES`,
  0 turns it off). If scripts call the API with a session cookie from another
  origin, move them to an agent token.
- **AI agent guardrails, on by default.** Agent deploys to prod wait for a
  person's approval, by default someone other than the user the agent acts
  for; single-person installs should turn **Separate approver** off on the
  Agents admin page. Agents are limited to 120 requests a minute and 30 deploys
  an hour, and can no longer take human-only actions (role bindings,
  thresholds, waivers, budgets, cluster admin and others) even when their
  user's roles allow it. See [agents.md](agents.md).
- New action `agent.manage`, held by platform and security admins.
- The audit log is hash-chained from this release on (migration
  `0015_enterprise_security`); older events show as `unchained` in
  verification. `TRUNCATE` on `audit_events` is now refused. New export and
  verify endpoints; see [audit.md](audit.md).
- `launchpad.yaml` gains `inputs` and `services[].inputEnv` for values a
  person sets per environment. Specs without them deploy as before.
- Clusters can run their own Rancher (migration `0016_multi_control_plane`).
  Existing clusters stay **central** and keep writing to `fleet/gitrepos`, so
  nothing changes until you switch a cluster to standalone on its Fleet tab.
  Then apply the root GitRepo the tab shows on that cluster; its environments
  move on their next deploy.
- The GitOps writer can sign in as a GitHub App instead of a token
  (`gitops.githubApp.appId`, `.installationId` and `secrets.gitopsApp`; env
  `LAUNCHPAD_GITOPS_APP_ID`, `LAUNCHPAD_GITOPS_APP_INSTALLATION_ID`,
  `LAUNCHPAD_GITOPS_APP_PRIVATE_KEY_FILE`). Token installs keep working
  unchanged. See [homelab.md](homelab.md#4-gitops-repository).
- The cluster install wizard has an **Agent image** field for mirrors, and
  fills its manifest correctly when the web image was built from a Windows
  checkout. If an agent installed with the wizard never reports, check that
  its `LAUNCHPAD_CLUSTER_NAME` is not `rke2-dev`.
- **Reapply the cluster agent RBAC** if you have not since the capacity
  release: the agent reads `externalsecrets` to report secrets waiting for
  values. Older agents keep working; environments just do not show the
  waiting state.
- First published release line. The Helm chart is now published as an OCI
  chart; installs from a checkout can switch to
  `oci://ghcr.io/23brewert/agentic-launchpad/charts/launchpad`.
- New gate check `quality.semver_tag`. Company threshold layers saved before
  this release do not gain it: add it to your layer if you want it.
- Cluster agents report their compatibility with the control plane; see
  [Version compatibility](#version-compatibility).
- New chart value `trustedCA` and `launchpad.yaml` field `services[].trustCA`
  for private CAs. Both are off by default, so nothing changes unless you set
  them. If you worked around a private CA with `extraEnv` and
  `NODE_EXTRA_CA_CERTS`, you can move to `trustedCA`. See
  [install.md](install.md#private-ca).
- New chart values `gitops.fleetClientSecretName` and `gitops.fleetWorkspace`
  (env `LAUNCHPAD_GITOPS_FLEET_CLIENT_SECRET`, `LAUNCHPAD_GITOPS_FLEET_WORKSPACE`)
  for private GitOps repositories and for deploying to Rancher's own cluster.
  Empty by default, which keeps today's behaviour.
- The base image check also reads Dockerfile `LABEL`s named
  `org.opencontainers.image.base.name` and `.base.digest` when the manifest has
  no annotations. Images that passed before still pass.
- **Reapply the cluster agent RBAC** (`deploy/cluster-agent/rbac.yaml`) when you
  upgrade agents. The agent now lists nodes, pods, PVCs, storage classes,
  resource quotas, node metrics and a few platform CRDs (read only) to report
  capacity and component health. Without it the agent keeps working and logs
  what it cannot read. The agent's resources went up to 96Mi/256Mi memory and
  it serves `/healthz`, `/readyz` and `/metrics` on port 8080
  (`LAUNCHPAD_HEALTH_ADDR`). See [capacity.md](capacity.md).
- Capacity checks on placement and deploy. Installs that already have clusters
  start in **warn** mode; new installs refuse placements that do not fit.
  Switch under Admin, Capacity and alerts when you are ready.
- `GET /api/v1/clusters` now needs `cluster.read` instead of `cluster.manage`.
  Platform admins have both; the new `cluster_viewer` role and
  `security_admin` gain read access.
- New chart values `alerts.evaluateSeconds` and `secrets.channels.name`
  (env `LAUNCHPAD_ALERT_EVALUATE_SECONDS`, `LAUNCHPAD_CHANNEL_SECRETS_DIR`).
  `LAUNCHPAD_NOTIFY_WEBHOOK_URL` keeps working and now also receives warning
  and critical alert notifications; unset it once you have set up channels if
  that is too much.
