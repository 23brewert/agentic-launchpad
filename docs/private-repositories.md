# Private registries and source repositories

Two things must be readable for a private app to ship: the image in its
registry, and the source repository Launchpad ties each image to. This page
covers both. Launchpad never stores a registry token or reads source code.

| What | Who reads it | How it gets access |
| --- | --- | --- |
| Image, while the gates verify and scan it | Launchpad's gate worker | Chart value `worker.registryAuth.secretName` |
| Image, when pods start | The cluster (kubelet) in each environment | **Registry credentials** under Admin, Secret stores |
| Source repository metadata | Launchpad's API | The GitOps GitHub App, a token, or nothing (public only) |

## Private registries

### Gate worker

The gate worker pulls the image's manifest, signature, provenance and SBOM.
For a private registry it needs a login, or the gate fails with
`401, authentication required`.

1. Create a read-only token. For ghcr.io: a classic personal access token with
   only `read:packages`, or a GitHub App installation token with **Packages:
   read**. For Artifactory or Harbor: a robot or read-only user.
2. Store it as a `kubernetes.io/dockerconfigjson` Secret in Launchpad's
   namespace:

   ```sh
   kubectl -n launchpad create secret docker-registry launchpad-registry-read \
     --docker-server=ghcr.io --docker-username=<user> --docker-password=<token>
   ```

   One Secret can hold several registries: build the `.dockerconfigjson` by
   hand with one entry per host under `auths`.
3. Set the chart value and upgrade:

   ```yaml
   worker:
     registryAuth:
       secretName: launchpad-registry-read
   ```

   The worker mounts it at `/etc/launchpad/registry/config.json` and sets
   `DOCKER_CONFIG`, so cosign, crane, syft and trivy all log in with it.
4. Register the image again (or promote it again) so the gate re-runs.

### Hosted apps: registry credentials

Pods in each environment pull with an image pull secret. Launchpad renders it
from a token kept in one of your [secret stores](secrets.md), the same way as
app secrets, so the token never passes through Launchpad, Git or agents.

1. Put the username and token in the secret store under one key, for example
   in Vault:

   ```sh
   vault kv put secret/registries/ghcr username=<user> token=<token>
   ```

2. Open **Admin > Secret stores > Private registries > Add credential**:
   - **Registry**: a host with an optional path. `ghcr.io/example-org` covers
     every image under that path; `ghcr.io` covers the whole host. Docker Hub
     images are matched as `docker.io/...`.
   - **Secret store** and **Key**: where you put the token. The key is the full
     key, not under a project's prefix, so one key serves every project in
     scope.
   - **Username property** and **Token property**: the field names under the
     key (`username` and `token` in the example above).
   - **Available to**: the whole organization, a department or team, or one
     project. **Environments**: the levels it serves. The secret store must
     also be enabled for those levels.
3. Deploy. For each service whose image a credential covers, the environment
   gets:
   - an `ExternalSecret` named `registry-<name>` that renders a
     `kubernetes.io/dockerconfigjson` Secret, and
   - `imagePullSecrets` on the service's ServiceAccount.

   Nothing goes in `launchpad.yaml`. Agents see which registries a project can
   pull from in `list_secret_stores` (`registryCredentials`), never the store
   key or the token.

A deploy is refused with `registry_credential_unavailable` when a credential
covers an image but its secret store is not available to the project in that
environment. Assign the store to the project's team or company and enable it
for the environment, or point the credential at a store the project can use.

The API is `GET`, `POST /api/v1/registry-credentials` and `GET`, `PUT`,
`DELETE /api/v1/registry-credentials/:id`. Managing credentials needs
`secret_store.manage` at the credential's scope, and only people may do it.
Every change is audited (`registry_credential.create`, `.update`, `.delete`).

### Instead of per-environment pull secrets

If every node should pull from the registry, you can configure the container
runtime instead: on RKE2, add the registry under `configs` in
`/etc/rancher/rke2/registries.yaml` on each node and restart RKE2. That grants
every workload on the node access, so prefer registry credentials, which are
scoped to the projects and environments you choose.

## Source repository check

Images pass the `built-from-project-repo` gate only when their verified
provenance names the project's repository. The check below makes sure that
repository exists and that Launchpad can see it, and records which repository
it was, so a repository deleted and re-created under the same name (a known
supply chain attack) is noticed.

When a project is created, or a person changes its repository, Launchpad calls
the forge's REST API for the repository's metadata (never its code) and records.
It checks GitHub (github.com or GitHub Enterprise Server), GitLab (gitlab.com or
self-managed) and Bitbucket (Cloud or Data Center):

| Field | Meaning |
| --- | --- |
| `status` | `accessible`, `not_found` (missing, or Launchpad cannot read it), `changed` (a different repository now sits at the URL), `unsupported_host`, or `error` |
| `repoId`, `fullName` | The forge's id (GitHub and GitLab numeric ids, Bitbucket Cloud's UUID, Bitbucket Data Center's id) and its path, such as `owner/name`, `group/subgroup/name` or `PROJECT/slug` |
| `visibility` | `public`, `private` or `internal` |
| `via` | `app`, `token` or `anonymous` |

The project page shows the result under **Source repository**, with **Check
again**. Agents get it as `repoAccess` in `get_project` and can re-run it with
`check_repo_access`.

### Modes

Chart value `sourceCheck.mode` (env `LAUNCHPAD_SOURCE_CHECK`):

| Mode | Project create or repository change | Deploy |
| --- | --- | --- |
| `off` | Not checked | Not checked |
| `warn` (default) | Checked and recorded, never refused | Not refused |
| `require` | Refused with `repo_not_accessible` when the repository is `not_found` or `changed`, or the check failed | Refused with `repo_not_accessible` while the last check is `not_found` or `changed` |

Repositories on other hosts are recorded as `unsupported_host` and never
refused. Air-gapped installs with no route to their forge should set `off`, or
point the forge's URL at the internal instance; otherwise each project create
waits up to ten seconds for the check to time out.

### Credentials

Best first:

1. **The GitOps GitHub App** (`gitops.githubApp`). Install it on the account
   that owns the source repositories; it needs no extra permission, since every
   App can read metadata of the repositories it is installed on. If that is a
   different installation from the GitOps one, set
   `sourceCheck.githubAppInstallationId`.
2. **A token**: `secrets.sourceToken` names a Secret with a fine-grained token
   that has **Metadata: read** on the source repositories (env
   `LAUNCHPAD_SOURCE_GITHUB_TOKEN_FILE` or `LAUNCHPAD_SOURCE_GITHUB_TOKEN`).
3. **Nothing**: only public repositories are visible. A private repository is
   recorded as `not_found`, so `require` mode refuses it.

### GitLab and Bitbucket

| Forge | Chart values | Env | Token |
| --- | --- | --- | --- |
| GitLab | `sourceCheck.gitlabUrl` (default `https://gitlab.com`; a self-managed URL with its relative path, if any), `secrets.sourceGitlabToken` | `LAUNCHPAD_SOURCE_GITLAB_URL`, `LAUNCHPAD_SOURCE_GITLAB_TOKEN_FILE` | A group or project access token, or a bot user's personal access token, with `read_api` and at least Reporter on the projects |
| Bitbucket Cloud | `sourceCheck.bitbucketUrl` (default `https://bitbucket.org`), `sourceCheck.bitbucketUsername`, `secrets.sourceBitbucketToken` | `LAUNCHPAD_SOURCE_BITBUCKET_URL`, `LAUNCHPAD_SOURCE_BITBUCKET_USERNAME`, `LAUNCHPAD_SOURCE_BITBUCKET_TOKEN_FILE` | A workspace or repository access token with read on repositories (leave the username empty), or an API token with `read:repository:bitbucket` plus the account's username |
| Bitbucket Data Center | `sourceCheck.bitbucketUrl` set to the server's base URL, `secrets.sourceBitbucketToken` | as above | An HTTP access token with Project read or Repository read |

Without a token each forge is checked anonymously, so only public
repositories are seen. The check reads one metadata endpoint per repository:
GitLab `GET /api/v4/projects/:path`, Bitbucket Cloud
`GET /2.0/repositories/:workspace/:slug`, Bitbucket Data Center
`GET /rest/api/1.0/projects/:key/repos/:slug`. Bitbucket Data Center
repository URLs may be the browse URL (`/projects/KEY/repos/slug`), the clone
URL (`/scm/key/slug.git`) or an SSH remote.

The `built-from-project-repo` gate compares the image's provenance with the
project's repository URL on every forge. Build provenance for GitLab and
Bitbucket comes from your CI (for example GitLab's SLSA provenance or a
`cosign attest` step); the GitOps writer stays GitHub-only.

GitHub Enterprise Server: set `sourceCheck.apiUrl`, or it uses `gitops.apiUrl`.

### Changing a project's repository

Only people can change the repository URL (action `project.repository`,
granted to platform admins, org unit admins and project maintainers), because
it decides which builds pass the provenance gate. Agents are refused with
`human_only`. Use **Change repository** on the project page or
`PUT /api/v1/projects/:id/repository` with `{"repoUrl": "..."}`. The change is
audited as `project.repo_change` with the old and new URL; each recheck
(`POST /api/v1/projects/:id/repo-check`, needs `project.deploy`) is audited as
`project.repo_check`.

### Requiring provenance

The source check confirms the repository; the gates confirm each image came
from it. `security.provenance_required` and `security.ci_build_required` are
required from stage up in the recommended company thresholds, and
`built-from-project-repo` compares the provenance with the project's
repository. To require them in dev and test as well, tighten the company or
team layer (see [gates.md](gates.md)).
