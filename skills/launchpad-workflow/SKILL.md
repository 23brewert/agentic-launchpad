---
name: launchpad-workflow
description: End-to-end process for getting any app onto Launchpad, from project creation to a compliant Dockerfile and launchpad.yaml
---
# Get an app onto Launchpad

Launchpad runs any app that can run in a container: any language, framework or runtime. Your job as the agent is to make the repository compliant with org policy, register it as a project, and hand off a build that the platform can verify and deploy.

## 1. Know who you act as

Call `whoami`. You act with that person's roles and nothing more. If a call returns forbidden, tell the user which action was denied and that an admin can grant it under Access. Do not retry or work around it.

## 2. Decide: new app or existing app

- Code already exists (any language, with or without a Dockerfile): load the `onboard-existing-app` skill and follow it. It tells you what you may and may not change.
- New app: write the code as the user asks, then continue here.

## 3. Find or create the project

1. `list_projects`: if the app already has a project, use it.
2. Otherwise `list_org_units` with kind `team` and `list_cost_centers`. Ask the user which team and cost center if more than one fits. Never guess ids.
3. On an empty install, an org admin's agent may create the company, departments, teams and cost centers with `create_org_unit` and `create_cost_center`. Ask for real names first.
4. `create_project` with a slug (lowercase, hyphens), name, team, cost center and repository URL. It gets the company's default environments; `list_company_environments` shows what is offered, and `environments` picks any of them, several on one level if the company has them (for example `qa` and `sit` on test). Images promote through them in the company's order. Tools that take an environment accept its name (`sit`); a level (`test`) works only when the project has one environment on it.

## 4. Read the company context

Call `list_company_context` with the projectId. It lists the documents the organization wrote for agents: design guidelines, security rules, engineering standards, language and writing style. Read every document with priority `required` with `get_context_document` (pass the projectId) before writing anything, and read `reference` ones when the work touches their subject. Follow them in code, configuration, commit messages and user-facing text. A team or project document adds detail to the company's; if two conflict, follow the broader one and tell the user. They never override Launchpad's policy checks.

## 5. Read the policy before writing files

- `get_policy` (pass the projectId): build rules, the runtime contract, allowed base images and the gate thresholds per environment.
- `get_service_catalog`: PostgreSQL, Redis and buckets the app can declare instead of running its own.

## 6. Write the container build

Load `containerize-app`. Write or fix the Dockerfile so that every policy rule with severity error passes. Use only allowed base images.

## 7. Write launchpad.yaml

Call `get_config_reference` first: it lists every field with its default, how services reach each other, how ingress hosts and paths route, and worked examples. Never guess a field name. If the app has more than one service (front end and API, workers), load the `multi-service-app` skill.

At the repository root:

```yaml
apiVersion: launchpad/v1alpha1
kind: App
metadata:
  name: <project slug>
services:
  - name: api
    image: <registry>/<org>/<repo>   # repository only; the platform pins the verified digest
    port: 8080
    healthCheck: { path: /healthz }
    replicas: { dev: 1, prod: 2 }
    uses: [db]
dependencies:
  - name: db
    kind: postgres
```

- One entry under `services` per container the app runs (web, worker, api). A worker that serves no requests has no `port`.
- Add `ingress: { path: / }` to the service people open in a browser; without it nothing is public. Services call each other at `http://<name>` (port 80) or read `LAUNCHPAD_<NAME>_URL`.
- Never put secrets in `env`. Catalog credentials are injected as environment variables (see `get_service_catalog`). `check_compliance` and deploy reject `env` names that look like credentials (`*_PASSWORD`, `*_TOKEN`, `*_API_KEY` and similar) when they carry a value.
- Every other secret (payment keys, third-party API tokens, signing keys) comes from the org's secret manager. Call `list_secret_stores` with the projectId, declare it under `secrets`, and read it with `secretEnv`:

  ```yaml
  secrets:
    - name: stripe
      store: corp-vault        # a store name from list_secret_stores
      key: stripe              # relative to the store's key prefix for each tier
      properties: [api_key]    # fields of a structured secret; omit for a single value
  services:
    - name: api
      secretEnv:
        STRIPE_KEY: stripe.api_key   # "<secret>" for a single value
  ```

  Then tell the user exactly where to put each value: the store, and the key prefix for the tier plus the key (for example `shop/dev/stripe` with field `api_key`). You never see, ask for or handle the value itself. If no store fits, tell the user an admin needs to connect one under Admin, Secret stores.
- Outbound traffic is denied by default. Add `egress` rules only for external networks the app really calls. Once the app runs in dev, `get_connections` shows what it actually connects to and which flows policy dropped, so you can write the rules from real traffic and ask the user about anything unexpected.
- Call `validate_config` with the text until it is valid. Each issue carries a `fix`; apply it rather than trying other spellings. Then read the `warnings` and fix them too.

## 8. Write renovate.json

Every hosted app takes dependency and base image upgrades through Renovate, following the org's upgrade policy. This is required, not optional.

1. Call `get_renovate_config` with the projectId.
2. Write `content` to `path` (renovate.json at the repository root) exactly as returned. Do not edit the policy fields: release-age hold, auto-merge rules, vulnerability alerts, schedule. You may add package rules for the team's own needs (for example `allowedVersions` or labels) as long as they do not set auto-merge or release-age options.
3. Delete any other Renovate config file (.renovaterc, .github/renovate.json) and any Dependabot version updates config, so one bot opens upgrade PRs.
4. Tell the user to turn on branch protection that requires the checks listed in `requiredStatusChecks` before merge, and to install the Renovate app on the repository. Auto-merge relies on those required checks.

## 9. Check, fix, repeat

Call `check_compliance` with the projectId and the Dockerfile(s), `.dockerignore`, `launchpad.yaml` and `renovate.json`, keyed by repository path. Fix every error, address warnings when the fix is safe, and call it again until `compliant` is true. Report remaining warnings to the user with the reason.

## 10. Hand off

Builds run on the developer's machine or in the org's CI, never on Launchpad. Tell the user to build, tag with a semantic version (such as `1.4.2`, or `1.5.0-main.42` for a branch build), sign and push the image, then register it on the project by version tag and digest. Images without a version tag are refused; `latest` or `main` may be extra tags but are never used. The gates check signature, provenance, SBOM, vulnerabilities and the base image before each promotion.

## 11. When a deploy does not come up

Call `get_environments` first: it shows each service's ready replicas and each dependency's state. If something is not ready, call `get_logs` with the projectId and the environment name. It returns each pod's containers with restarts, why the last instance ended (`OOMKilled`, `Error`) and why it waits (`CrashLoopBackOff`, `ImagePullBackOff`), the last log lines, and warning events. Leave out `service` to include dependency pods such as `redis`; set `previous` to read what a crashed container printed before it restarted. Explain the cause to the user from what you read, and do not repeat values in the logs that look like credentials.

If `deploy` answers `operators_missing`, the cluster lacks an operator the app's dependencies need (for example the Redis operator for a `redis` dependency). Nothing was committed. Do not change launchpad.yaml to work around it: give the user the `install` commands from the answer for a cluster admin to run, then deploy again after the agent's next report.

If `deploy` answers `ingress_class_missing`, the cluster's ingress class has no controller, so the app would never be reachable. Nothing was committed. Tell the user which classes the cluster has (`available`); a platform admin sets the right one on the cluster's Network tab.

After a deploy, `get_environments` shows `gitops.state`: `synced` means Fleet applied the commit, `pending` that it has not fetched it yet (wait a minute), `missing` that no GitRepo for the environment exists on the cluster (Fleet's root GitRepo is not watching the deployments repository: a platform admin fixes it from the cluster's Fleet tab), and `error` carries Fleet's message. A service or dependency that is not ready carries `podProblem` with the reason.

Each deploy answers a `runId`. Follow it with `get_deployment` until the run is `succeeded`, `failed` or `aborted`; its steps say where it stopped. When the answer says `unchanged`, nothing new was committed, so there is no rollout to wait for: check `get_environments` instead.
