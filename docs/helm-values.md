# Helm values reference

<!-- Generated from deploy/helm/launchpad/values.yaml by `pnpm --filter @launchpad/docs values`. Do not edit by hand. -->

Every value the Launchpad chart takes, with its default and what it does, generated from
[values.yaml](https://github.com/23brewert/agentic-launchpad/blob/main/deploy/helm/launchpad/values.yaml).
Secrets are never values: create Kubernetes Secrets and point the chart at them under `secrets`.
[install.md](install.md) walks through a first install and [first-cluster.md](first-cluster.md) lists
what each workload cluster needs.

## Top level

| Value | Default | Meaning |
| --- | --- | --- |
| `nameOverride` | `""` | Replaces the chart name in object names (the release name stays). |
| `fullnameOverride` | `""` | Replaces the whole `<release>-<chart>` prefix of object names. |
| `appUrl` | `""` | Public URL of the portal, for example https://launchpad.example.com. Required. OIDC redirects, OAuth issuer and links are built from it. |
| `mcpUrl` | `""` | Public MCP URL. Defaults to `<appUrl>/mcp`. OAuth tokens are bound to exactly this URL. |
| `imagePullSecrets` | `[]` | Secrets for a private registry or mirror, as [{ name: regcred }]. |
| `catalogImages` | `{}` | Allowed catalog images, by kind and version (see docs/integrations.md). Rendered as JSON. Platform admins can add or replace entries on Admin > Images and mirrors. |
| `demoData` | `false` | Example organization and projects for a demo install. Keep false for real installs. |
| `extraEnv` | `[]` | Extra environment variables for the API, for example LAUNCHPAD_BRAND_NAME. Use valueFrom for anything secret. |
| `podAnnotations` | `{}` | Annotations added to every pod. |
| `podLabels` | `{}` | Labels added to every pod. |
| `nodeSelector` | `{}` | Standard Kubernetes scheduling settings, applied to every component. |
| `tolerations` | `[]` | Tolerations for every component's pods. |
| `affinity` | `{}` | Affinity rules for every component's pods. |
| `topologySpreadConstraints` | `[]` | Topology spread constraints for every component's pods. |
| `priorityClassName` | `""` | PriorityClass for every component's pods. Empty: the cluster default. |

## `image`

| Value | Default | Meaning |
| --- | --- | --- |
| `image` |  |  |
| `image.registry` | `ghcr.io` | Images are `<registry>/<repository` `prefix>/<component>:<tag>`. |
| `image.repositoryPrefix` | `23brewert/agentic-launchpad` | Path under the registry. A mirror keeps the same component names. |
| `image.tag` | `""` | Defaults to the chart's appVersion. Must be a version, such as 0.2.0 or a main build such as 0.2.0-main.42 (recommended). main and latest also work and are pulled on every pod start, so pods can drift between builds; pin a version for anything with more than one environment. |
| `image.pullPolicy` | `IfNotPresent` | Kubernetes imagePullPolicy for every component. |

## `secrets`

| Value | Default | Meaning |
| --- | --- | --- |
| `secrets` |  | Existing Secrets. Nothing secret is ever rendered from values. |
| `secrets.database` |  | Connection URI for PostgreSQL. The `<cluster>-app` Secret that CloudNativePG creates works as is with key `uri`. Required. |
| `secrets.database.name` | `launchpad-database` |  |
| `secrets.database.key` | `uri` |  |
| `secrets.secretKey` |  | 32 random bytes, base64 (openssl rand -base64 32). Seals sessions and tokens. Required. |
| `secrets.secretKey.name` | `launchpad-secret-key` |  |
| `secrets.secretKey.key` | `LAUNCHPAD_SECRET_KEY` |  |
| `secrets.adminPassword` |  | Password of the built-in local admin (at least 14 characters). Optional: leave the name empty to skip creating the local admin. |
| `secrets.adminPassword.name` | `""` |  |
| `secrets.adminPassword.key` | `LAUNCHPAD_ADMIN_PASSWORD` |  |
| `secrets.oidc` |  | OIDC client secret. Optional for public clients. |
| `secrets.oidc.name` | `""` |  |
| `secrets.oidc.key` | `OIDC_CLIENT_SECRET` |  |
| `secrets.gitops` |  | Token that can write contents to the GitOps repository. Mounted as a file. Deploys answer 503 until gitops.repository and this are set. |
| `secrets.gitops.name` | `""` |  |
| `secrets.gitops.key` | `token` |  |
| `secrets.gitopsApp` |  | Or a GitHub App's private key (see gitops.githubApp). Mounted as a file. |
| `secrets.gitopsApp.name` | `""` |  |
| `secrets.gitopsApp.key` | `private-key.pem` |  |
| `secrets.sourceToken` |  | Token for the source repository check when no GitHub App is set: a fine-grained token with Metadata: read on the source repositories. Mounted as a file. |
| `secrets.sourceToken.name` | `""` |  |
| `secrets.sourceToken.key` | `token` |  |
| `secrets.sourceGitlabToken` |  | GitLab token for the source repository check: read_api, Reporter or higher on the source projects (sourceCheck.gitlabUrl). Mounted as a file. |
| `secrets.sourceGitlabToken.name` | `""` |  |
| `secrets.sourceGitlabToken.key` | `token` |  |
| `secrets.sourceBitbucketToken` |  | Bitbucket token for the source repository check: a Cloud access token or API token (with sourceCheck.bitbucketUsername), or a Data Center HTTP access token with repository read. Mounted as a file. |
| `secrets.sourceBitbucketToken.name` | `""` |  |
| `secrets.sourceBitbucketToken.key` | `token` |  |
| `secrets.notifyWebhook` |  | Incoming webhook URL (Slack, Teams or similar) for auto-teardown warnings. Optional. |
| `secrets.notifyWebhook.name` | `""` |  |
| `secrets.notifyWebhook.key` | `url` |  |
| `secrets.channels` |  | Notification channel secrets: Slack, Teams and webhook URLs, webhook signing secrets and SMTP passwords, one key each (for example slack-platform). Channels added under Admin > Notifications name a key; values never enter the database. Mounted read-only into the API at /etc/launchpad/channels. |
| `secrets.channels.name` | `""` |  |

## `trustedCA`

| Value | Default | Meaning |
| --- | --- | --- |
| `trustedCA` |  | A private CA that Launchpad must trust: your IdP (for example authentik), PostgreSQL with sslmode=verify-full, the GitOps host, registries and OpenCost. Point at a Secret or a ConfigMap holding the PEM bundle; a trust-manager Bundle's target ConfigMap works as is. Added to the public roots, not instead of them. Used by the API, MCP server and gate worker. |
| `trustedCA.secret` |  | A Secret with the PEM bundle: its name (empty: none) and key. |
| `trustedCA.secret.name` | `""` |  |
| `trustedCA.secret.key` | `ca.crt` |  |
| `trustedCA.configMap` |  | Or a ConfigMap with the PEM bundle, such as a trust-manager Bundle's target. |
| `trustedCA.configMap.name` | `""` |  |
| `trustedCA.configMap.key` | `ca.crt` |  |

## `auth`

| Value | Default | Meaning |
| --- | --- | --- |
| `auth` |  |  |
| `auth.cookieSecure` | `true` | Send cookies only over https. Keep true unless the portal is served over plain http. |
| `auth.sessionHours` | `12` | Longest a browser session lasts, in hours, active or not. |
| `auth.sessionIdleMinutes` | `60` | Sign a browser session out after this many minutes without activity. 0 turns it off. |
| `auth.rateLimitPerMinute` | `600` | API requests per minute for each user, per API replica. 0 turns it off. |
| `auth.localLogin` | `true` | Built-in local admin for first setup and break-glass access (MFA enforced). |
| `auth.adminEmail` | `""` | Email of the built-in local admin. Required when localLogin is true and secrets.adminPassword is set. |
| `auth.adminGroup` | `""` | IdP group whose members become platform admins. |
| `auth.scimRequired` | `false` | Refuse OIDC sign-in for people the IdP has not provisioned over SCIM. Turn on only after SCIM provisioning runs. See docs/scim.md. |
| `auth.oauthMetadataDocuments` | `true` | Allow agents to identify with a Client ID Metadata Document URL. |

## `oidc`

| Value | Default | Meaning |
| --- | --- | --- |
| `oidc` |  |  |
| `oidc.issuer` | `""` | Leave the issuer empty to use local sign-in only. |
| `oidc.clientId` | `""` | Client ID registered with the IdP for Launchpad. |
| `oidc.scopes` | `openid profile email` | Scopes requested at sign-in, space separated. |
| `oidc.groupsClaim` | `groups` | ID token claim that lists the user's groups, for RBAC bindings and adminGroup. |
| `oidc.redirectUri` | `""` | Defaults to `<appUrl>/auth/callback`. |

## `gitops`

| Value | Default | Meaning |
| --- | --- | --- |
| `gitops` |  |  |
| `gitops.repository` | `""` | Repository Fleet watches, as owner/name. |
| `gitops.branch` | `main` | Branch Launchpad commits to and Fleet watches. |
| `gitops.apiUrl` | `""` | GitHub Enterprise Server API base, for example https://github.example.com/api/v3. |
| `gitops.fleetRepoUrl` | `""` | URL Fleet clones, when it differs from the GitHub URL. |
| `gitops.fleetClientSecretName` | `""` | Secret in the Fleet workspace (fleet-default) with Git credentials, for a private repository. Each GitRepo Launchpad writes references it. |
| `gitops.fleetWorkspace` | `""` | Fleet workspace for the GitRepos. Empty means fleet-default (downstream clusters); fleet-local deploys to the cluster Rancher itself runs on. |
| `gitops.githubApp` |  | A GitHub App instead of a token: Launchpad mints short-lived installation tokens narrowed to the repository. Needs secrets.gitopsApp. See docs/install.md. |
| `gitops.githubApp.appId` | `""` |  |
| `gitops.githubApp.installationId` | `""` |  |

## `sourceCheck`

| Value | Default | Meaning |
| --- | --- | --- |
| `sourceCheck` |  | Checks that Launchpad can read each project's source repository (metadata only, never code) when a project is created or its repository changes, and records the repository id and visibility. GitHub and GitHub Enterprise Server. |
| `sourceCheck.mode` | `warn` | off, warn (record the result, never refuse) or require (refuse projects and deploys whose repository Launchpad cannot read, or that was replaced). |
| `sourceCheck.apiUrl` | `""` | GitHub Enterprise Server API base. Empty uses gitops.apiUrl, then github.com. |
| `sourceCheck.githubAppInstallationId` | `""` | Installation of the GitOps GitHub App (gitops.githubApp) on the account that owns the source repositories. Empty uses the GitOps installation. Without an App, secrets.sourceToken is used; without either, only public repositories can be read. |
| `sourceCheck.gitlabUrl` | `""` | GitLab to check: gitlab.com, or a self-managed URL with its relative path. |
| `sourceCheck.bitbucketUrl` | `""` | Bitbucket to check: bitbucket.org (Cloud), or a Data Center base URL. |
| `sourceCheck.bitbucketUsername` | `""` | Bitbucket Cloud only: the account an API token or app password belongs to. Leave empty for access tokens and for Data Center. |

## `tls`

| Value | Default | Meaning |
| --- | --- | --- |
| `tls` |  |  |
| `tls.clusterIssuer` | `""` | Default cert-manager issuer that environment ingresses use for certificates, on every cluster without its own setting (Admin > Clusters > Network). Empty serves those environments over plain HTTP. |
| `tls.issuerKind` | `ClusterIssuer` | ClusterIssuer serves every namespace. Issuer needs an issuer of that name in each environment's namespace. |
| `tls.redirect` | `false` | Redirect plain HTTP to HTTPS. Rendered for Traefik and ingress-nginx ingress classes; other controllers keep their own behavior. |

## `gates`

| Value | Default | Meaning |
| --- | --- | --- |
| `gates` |  |  |
| `gates.evidenceMaxAgeHours` | `24` | Evidence older than this is collected again before a promotion. |

## `alerts`

| Value | Default | Meaning |
| --- | --- | --- |
| `alerts` |  |  |
| `alerts.evaluateSeconds` | `60` | How often the API evaluates capacity, cluster agent, component and environment alerts, in seconds. One replica evaluates at a time. 0 turns it off. Slack, Teams, email and Alertmanager channels need API egress to those hosts (networkPolicy.egress). |

## `lifecycle`

| Value | Default | Meaning |
| --- | --- | --- |
| `lifecycle` |  |  |
| `lifecycle.sweepMinutes` | `60` | How often auto-teardown looks for idle or unrenewed environments, in minutes. 0 turns it off. The policy is set in the portal under Admin > Auto-teardown and is off for prod by default. |

## `externalSecrets`

| Value | Default | Meaning |
| --- | --- | --- |
| `externalSecrets` |  | Secret stores (Admin, Secret stores) render ClusterSecretStores whose credentials live in this namespace on every workload cluster, where the External Secrets Operator runs. |
| `externalSecrets.namespace` | `external-secrets` |  |

## `costs`

| Value | Default | Meaning |
| --- | --- | --- |
| `costs` |  | Spend and budgets from OpenCost (see docs/costs.md). Each cluster's OpenCost URL is set on the cluster in the portal. The API needs network access to those URLs. |
| `costs.collectMinutes` | `60` | How often the API reads OpenCost, in minutes. 0 turns collection off. |
| `costs.currency` | `USD` | ISO 4217 currency OpenCost reports in. |
| `costs.shareIdle` | `false` | Spread idle cluster capacity over workloads (OpenCost shareIdle). |

## `clusterAgent`

| Value | Default | Meaning |
| --- | --- | --- |
| `clusterAgent` |  | Cluster agents upgraded from the Clusters page pull from here. Empty means ghcr.io/23brewert/agentic-launchpad/cluster-agent. A mirror must keep the signatures (cosign copy). |
| `clusterAgent.imageRepository` | `""` |  |

## `serviceAccount`

| Value | Default | Meaning |
| --- | --- | --- |
| `serviceAccount` |  |  |
| `serviceAccount.create` | `true` | Create the ServiceAccount the pods run as. False uses an existing one named below. |
| `serviceAccount.name` | `""` | Defaults to the release's full name. |
| `serviceAccount.annotations` | `{}` | Annotations on the ServiceAccount, for example for workload identity. |

## `podSecurityContext`

| Value | Default | Meaning |
| --- | --- | --- |
| `podSecurityContext` |  | Pod and container security settings for every component. They meet the restricted Pod Security Standard. |
| `podSecurityContext.runAsNonRoot` | `true` | Refuse to start a container that would run as root. |
| `podSecurityContext.seccompProfile` |  | The container runtime's default seccomp profile. |
| `podSecurityContext.seccompProfile.type` | `RuntimeDefault` |  |

## `containerSecurityContext`

| Value | Default | Meaning |
| --- | --- | --- |
| `containerSecurityContext` |  |  |
| `containerSecurityContext.allowPrivilegeEscalation` | `false` | No setuid escalation. |
| `containerSecurityContext.readOnlyRootFilesystem` | `true` | Writable paths are emptyDir mounts only. |
| `containerSecurityContext.capabilities` |  | Linux capabilities dropped from every container. |
| `containerSecurityContext.capabilities.drop` | `[ALL]` |  |

## `api`

| Value | Default | Meaning |
| --- | --- | --- |
| `api` |  | The REST API, portal backend and alert evaluator. |
| `api.replicas` | `2` | API pods. Alert evaluation and the auto-teardown sweep run on one at a time. |
| `api.trustProxy` | `"1"` | Trust X-Forwarded-For from the ingress controller (one hop), so rate limits and the audit log see real client addresses. Empty disables it. |
| `api.image` | `{}` | Defaults to `<registry>/<repositoryPrefix>/api`. Set repository, tag or digest to override. |
| `api.resources` |  | Requests and limits for each API pod. |
| `api.resources.requests` | `{ cpu: 100m, memory: 256Mi }` |  |
| `api.resources.limits` | `{ cpu: "1", memory: 512Mi }` |  |
| `api.pdb` |  | PodDisruptionBudget: keeps minAvailable pods up during node drains. |
| `api.pdb.enabled` | `true` |  |
| `api.pdb.minAvailable` | `1` |  |

## `worker`

| Value | Default | Meaning |
| --- | --- | --- |
| `worker` |  | The gate worker: verifies signatures, attestations and scans images. |
| `worker.enabled` | `true` | Run the gate worker. Without it, registered images stay pending. |
| `worker.replicas` | `1` | Worker pods. Each takes one image at a time from the queue. |
| `worker.image` | `{}` | Defaults to `<registry>/<repositoryPrefix>/gate-worker`. Set repository, tag or digest to override. |
| `worker.pollSeconds` | `5` | How often an idle worker checks the queue, in seconds. |
| `worker.existingConfigMap` | `""` | Verifier trust policy (packages/verifier/README.md), rendered to a ConfigMap. Set existingConfigMap (key verifier.json) to manage it yourself instead. |
| `worker.verifierConfig` |  |  |
| `worker.verifierConfig.trust` | `a list, see values.yaml` | Signers images and attestations must be signed by (keyless or key). |
| `worker.verifierConfig.scanner` | `trivy` | Vulnerability scanner the worker runs. |
| `worker.verifierConfig.policies` |  |  |
| `worker.verifierConfig.policies.dirs` | `[/etc/launchpad/policies/gates]` | Rego policy folders the gates evaluate. |
| `worker.agentSigner` |  | Cluster agent upgrades from the Clusters page install only images this signer signed (empty: Launchpad's own release workflows). |
| `worker.agentSigner.identityRegexp` | `""` |  |
| `worker.agentSigner.issuer` | `""` |  |
| `worker.registryAuth` |  | Read images from private registries (for example ghcr.io packages that are not public). Name a kubernetes.io/dockerconfigjson Secret in the release namespace; the worker's verify and scan tools log in with it. Use a read-only token (for ghcr.io: read:packages). Hosted apps pull with registry credentials set under Admin, Secret stores, not with this. |
| `worker.registryAuth.secretName` | `""` |  |
| `worker.cacheSizeLimit` | `4Gi` | Scanner databases and cosign's cache. Lost on restart unless you mount a volume. |
| `worker.resources` |  | Requests and limits for each worker pod. Scans need the memory. |
| `worker.resources.requests` | `{ cpu: 250m, memory: 1Gi }` |  |
| `worker.resources.limits` | `{ cpu: "2", memory: 4Gi }` |  |

## `backup`

| Value | Default | Meaning |
| --- | --- | --- |
| `backup` |  | Scheduled backups of Launchpad's own PostgreSQL database (pg_dump), kept on a volume and optionally copied to an S3-compatible bucket. Restore with deploy/helm/restore-launchpad-db.sh. See docs/backup-restore.md. If the database runs on CloudNativePG, its own backups (Barman to object storage) give point-in-time recovery; use those instead or as well. |
| `backup.enabled` | `false` |  |
| `backup.schedule` | `"15 2 * * *"` | Cron schedule, in timeZone (empty: the cluster's, usually UTC). |
| `backup.timeZone` | `""` |  |
| `backup.retentionDays` | `14` | Dumps older than this are deleted from the volume (not from the bucket: use a bucket lifecycle rule there). |
| `backup.activeDeadlineSeconds` | `3600` | Stop a backup that runs longer than this. |
| `backup.image` |  | pg_dump must be the same major version as the server, or newer. |
| `backup.image.repository` | `docker.io/library/postgres` |  |
| `backup.image.tag` | `18-alpine` |  |
| `backup.runAsUser` | `70` | UID of the postgres user in that image. |
| `backup.persistence` |  |  |
| `backup.persistence.enabled` | `true` | A PersistentVolumeClaim for the dumps, kept when the release is uninstalled. Disabled, dumps live only until the job ends, so set s3. |
| `backup.persistence.existingClaim` | `""` | Use this claim instead of creating one. |
| `backup.persistence.storageClassName` | `""` | Storage class for the created claim. Empty uses the cluster default. |
| `backup.persistence.size` | `20Gi` | Size of the created claim. Room for retentionDays dumps. |
| `backup.s3` |  |  |
| `backup.s3.bucket` | `""` | Copy each dump to this bucket. Empty keeps dumps on the volume only. |
| `backup.s3.endpoint` | `""` | S3 API endpoint, for example https://minio.example.internal or https://s3.amazonaws.com. |
| `backup.s3.prefix` | `launchpad/` | Key prefix inside the bucket. |
| `backup.s3.region` | `us-east-1` | Region for the S3 API. MinIO accepts any. |
| `backup.s3.secretName` | `""` | Secret in the release namespace with keys accessKey and secretKey. |
| `backup.s3.image` |  | Uploads with the AWS CLI, which speaks to any S3-compatible endpoint. |
| `backup.s3.image.repository` | `public.ecr.aws/aws-cli/aws-cli` |  |
| `backup.s3.image.tag` | `2.43.7` |  |
| `backup.resources` |  | Requests and limits for the dump and upload containers. |
| `backup.resources.requests` | `{ cpu: 100m, memory: 256Mi }` |  |
| `backup.resources.limits` | `{ cpu: "1", memory: 1Gi }` |  |

## `mcp`

| Value | Default | Meaning |
| --- | --- | --- |
| `mcp` |  | The MCP server agents connect to. |
| `mcp.enabled` | `true` | Serve MCP at mcpUrl. |
| `mcp.replicas` | `2` |  |
| `mcp.image` | `{}` | Defaults to `<registry>/<repositoryPrefix>/mcp-server`. Set repository, tag or digest to override. |
| `mcp.resources` |  | Requests and limits for each MCP pod. |
| `mcp.resources.requests` | `{ cpu: 50m, memory: 128Mi }` |  |
| `mcp.resources.limits` | `{ cpu: 500m, memory: 256Mi }` |  |
| `mcp.pdb` |  | PodDisruptionBudget: keeps minAvailable pods up during node drains. |
| `mcp.pdb.enabled` | `true` |  |
| `mcp.pdb.minAvailable` | `1` |  |

## `web`

| Value | Default | Meaning |
| --- | --- | --- |
| `web` |  | The portal's static files. |
| `web.enabled` | `true` | Serve the portal. Off for an API-only install. |
| `web.replicas` | `2` |  |
| `web.image` | `{}` | Defaults to `<registry>/<repositoryPrefix>/web`. Set repository, tag or digest to override. |
| `web.resources` |  | Requests and limits for each web pod. |
| `web.resources.requests` | `{ cpu: 10m, memory: 32Mi }` |  |
| `web.resources.limits` | `{ cpu: 200m, memory: 128Mi }` |  |
| `web.pdb` |  | PodDisruptionBudget: keeps minAvailable pods up during node drains. |
| `web.pdb.enabled` | `true` |  |
| `web.pdb.minAvailable` | `1` |  |

## `ingress`

| Value | Default | Meaning |
| --- | --- | --- |
| `ingress` |  | The Ingress for Launchpad's own portal, API and MCP server. Environments get their HTTPS from tls above, not from here. |
| `ingress.enabled` | `true` | Render the Ingress. Off when you route to the Services another way. |
| `ingress.className` | `traefik` | RKE2 ships Traefik as the default ingress controller for new clusters. Use "nginx" for clusters that still run ingress-nginx. |
| `ingress.annotations` | `{}` | Annotations on the Ingress, for example cert-manager.io/cluster-issuer to get the portal's certificate from cert-manager. |
| `ingress.hosts` | `a list, see values.yaml` | Every host serves the portal and routes /api, /auth, /oauth, /.well-known and /mcp to the API and MCP server. |
| `ingress.tls` | `[]` | TLS for the portal's hosts, as Ingress tls entries (secretName and hosts). |

## `networkPolicy`

| Value | Default | Meaning |
| --- | --- | --- |
| `networkPolicy` |  |  |
| `networkPolicy.enabled` | `true` | NetworkPolicies that let only the ingress controller and the components themselves reach Launchpad's pods. |
| `networkPolicy.ingressController` |  | Where the ingress controller runs. RKE2 runs Traefik and ingress-nginx in kube-system. |
| `networkPolicy.ingressController.namespaceSelector` |  |  |
| `networkPolicy.ingressController.namespaceSelector.matchLabels` |  |  |
| `networkPolicy.ingressController.podSelector` | `{}` |  |
| `networkPolicy.extraApiIngress` | `[]` | Extra ingress sources for the API, for example a monitoring namespace. |
| `networkPolicy.egress` | `[]` | Egress is open by default: the API calls the IdP, PostgreSQL and the GitOps host, and the worker pulls from any registry the org uses. List egress rules here to restrict it; DNS is always allowed when this is set. |
