# Access control reference

Every API call checks role bindings. This page lists the exact values the API accepts. The source of truth is `packages/core/src/rbac.ts`; update this page when that file changes.

## How a decision is made

1. The request must carry a complete session (OIDC sign-in, or local sign-in that passed MFA). Otherwise the API answers 401.
2. The API collects the caller's bindings: those bound to the user's id, plus those bound to any group in the user's IdP groups claim.
3. The call is allowed when any of those bindings grants a role that allows the action, at the resource's scope or above it. Otherwise the API answers 403 and writes the denial to the audit log.

Scopes inherit downward: global covers everything, a company covers its departments, a department covers its teams, and a team covers its projects.

## Roles

| Role value | Who it is for | Allowed actions |
| --- | --- | --- |
| `platform_admin` | Runs Launchpad. Global scope only. | All actions |
| `security_admin` | Security team | `project.read`, `waiver.manage`, `threshold.manage`, `base_image.manage`, `audit.read`, `cost.read`, `secret_store.manage`, `cluster.read`, `agent.manage`, `project.logs`, `context.manage` |
| `org_unit_admin` | Head of a department or team | `org.manage`, `cost_center.manage`, `project.create`, `project.read`, `project.update`, `threshold.manage`, `role_binding.manage`, `cost.read`, `budget.manage`, `project.renew`, `secret_store.manage`, `alert.manage`, `alert.respond`, `context.manage`, `project.repository` |
| `project_maintainer` | Owns a project | `project.read`, `project.update`, `project.deploy`, `promotion.approve`, `threshold.manage`, `cost.read`, `project.renew`, `alert.manage`, `alert.respond`, `project.logs`, `context.manage`, `project.repository` |
| `developer` | Works on a project | `project.read`, `project.deploy`, `cost.read`, `project.logs` |
| `approver` | Signs off promotions | `project.read`, `promotion.approve`, `waiver.manage`, `cost.read` |
| `viewer` | Read only | `project.read`, `audit.read`, `cost.read` |
| `cluster_viewer` | Operations staff who watch clusters. Global scope only. | `cluster.read`, `alert.respond`, `cost.read` |

## Actions

| Action | Checked by | Scope checked |
| --- | --- | --- |
| `org.manage` | `POST /api/v1/org-units`, `PATCH /api/v1/org-units/:id` (rename) | The parent unit, or global for the company; the unit itself for a rename |
| `org.manage` | `PUT`, `DELETE /api/v1/admin/branding`, `POST`, `DELETE /api/v1/admin/registry-mirrors` | Global, so platform admins only |
| `org.manage` | `PUT /api/v1/admin/upgrade-policy` | The company |
| `cost_center.manage` | `POST /api/v1/cost-centers` | The owning unit |
| `project.create` | `POST /api/v1/projects` | The team |
| `project.read` | `GET /api/v1/projects`, `GET /api/v1/projects/:id`, `GET /api/v1/projects/:id/role-bindings`, `GET /api/v1/projects/:id/environments`, image, gate, threshold, waiver and upgrade policy reads, `GET /api/v1/projects/:id/renovate-config`, `POST /api/v1/compliance/check` with a `projectId` | The project (the list shows only readable projects) |
| `project.update` | `PUT /api/v1/projects/:id/environments/:tier/cluster` (placement) and the `place_environment` MCP tool; other project changes coming | The project |
| `project.deploy` | Image registration, re-verification, promotion to dev, test and stage, waiver requests, `POST /api/v1/projects/:id/environments/:tier/deploy` | The project |
| `promotion.approve` | `POST /api/v1/projects/:id/promotions` to prod | The project |
| `waiver.manage` | Waiver approve, reject, revoke (never your own request) | The project |
| `threshold.manage` | `PUT` thresholds on the company, a team or a project; `PUT`, `DELETE` upgrade policy overrides on a team (`/api/v1/org-units/:id/upgrade-policy`) or a project (`/api/v1/projects/:id/upgrade-policy`) | That org unit or project |
| `base_image.manage` | `POST`, `PUT`, `DELETE /api/v1/admin/base-images` | Global |
| `role_binding.manage` | `GET`, `POST`, `DELETE /api/v1/role-bindings`; at global scope also `GET`, `POST`, `DELETE /api/v1/admin/scim-tokens` (see [scim.md](scim.md)) | The binding's scope (listing needs global) |
| `cluster.read` | `GET /api/v1/clusters`, `GET /api/v1/clusters/:name/fleet`, `GET /api/v1/clusters/:name/capacity`, `.../capacity/history`, `.../components`, `GET /api/v1/admin/capacity-policy`, company and cluster alert threshold reads, every alert (others see only their projects' alerts), full detail in `GET /api/v1/clusters/headroom` and `POST /api/v1/placement/check` | Global |
| `alert.manage` | `PUT`, `DELETE` alert thresholds on the company, a cluster, an org unit or a project; notification channels and alert routes | Global for the company and clusters; otherwise that org unit or project |
| `alert.respond` | `POST /api/v1/alerts/:id/ack`, `POST`, `DELETE /api/v1/alert-silences` | The alert's project, or global for cluster alerts |
| `cluster.manage` | `POST /api/v1/clusters`, `PUT /api/v1/clusters/:name/fleet`, `PUT /api/v1/clusters/:name/placement` (prices and traits), `PUT /api/v1/admin/capacity-policy`, overriding a capacity refusal, `POST /api/v1/clusters/:name/token`, `PUT /api/v1/clusters/:name/opencost`, `POST /api/v1/costs/collect` | Global (platform admins only) |
| `cost.read` | `GET /api/v1/projects/:id/costs`; filters `GET /api/v1/costs/summary` and `GET /api/v1/budgets` to org units bound at or below the caller's binding, plus readable projects | The project, or the org unit |
| `budget.manage` | `POST /api/v1/budgets`, `PATCH`, `DELETE /api/v1/budgets/:id`; deploying over a hard-capped budget with a reason (needed on every breached budget); `PUT /api/v1/admin/cost-rates` on the company (see [costs.md](costs.md)) | The org unit, the cost center's owning unit, or the project |
| `secret_store.manage` | `POST /api/v1/secret-stores`, `PUT`, `DELETE /api/v1/secret-stores/:id`; the same for `/api/v1/registry-credentials` (see [private-repositories.md](private-repositories.md)); filters both lists to what the caller can manage | The store's or credential's scope: global, the org unit or the project |
| `project.repository` | `PUT /api/v1/projects/:id/repository`: change the project's source repository, which decides which builds pass the provenance gate | The project |
| `audit.read` | `GET /api/v1/audit`, `GET /api/v1/audit/export`, `GET /api/v1/audit/verify` | The company |
| `project.logs` | `GET /api/v1/projects/:id/environments/:env/logs` and the `get_logs` MCP tool: pod logs and events, read through the cluster agent and audited (see [logs.md](logs.md)) | The project |
| `context.manage` | `POST /api/v1/context-documents`, `PUT`, `DELETE /api/v1/context-documents/:id`: company context documents for agents (see [company-context.md](company-context.md)) | The document's scope: global, the org unit or the project |
| `agent.manage` | `GET`, `PUT /api/v1/admin/agent-policy` (kill switch, limits, approval tiers), `POST /api/v1/admin/agent-tokens/revoke-all` | Global (platform and security admins) |
| `project.deploy` | Also: `POST /api/v1/projects/:id/repo-check` (check the source repository again) | The project |
| `project.deploy` | Also: `POST /api/v1/projects/:id/environments/:env/rollouts/:service/:action` and the `control_rollout` MCP tool: abort or retry a canary or blue-green release, and promote it outside prod | The project |
| `promotion.approve` | Also: promoting a canary or blue-green release in a prod-level environment | The project |
| `project.deploy` | Also: approving or rejecting an agent's held deploy (`POST /api/v1/agent-approvals/:id/approve`, `/reject`), setting environment inputs | The project |

### Actions only a person can take

These actions are refused to AI agents even when the user they act for holds
the role: `promotion.approve`, `waiver.manage`, `role_binding.manage`,
`agent.manage`, `threshold.manage`, `alert.manage`, `budget.manage`,
`secret_store.manage`, `base_image.manage`, `cluster.manage`, `context.manage` and
`project.repository`. So are
approving an agent's request, setting environment inputs, overriding a
capacity refusal and deploying over a budget hard cap. The agent gets `403 human_only` with a message to pass to the
user, and the refusal is audited. See [agents.md](agents.md).

Listing org units, cost centers and the base image allowlist is open to any signed-in user, so pickers can show the org tree and builds can pick an approved base. `GET /api/v1/me/bindings` returns the caller's own bindings (direct and through groups), so the portal shows only what they can use. `GET /api/v1/admin/upgrade-policy` and `GET /api/v1/admin/registry-mirrors` are also open to any signed-in user, so agents and build templates can follow them.

## Binding fields

`POST /api/v1/role-bindings` takes:

| Field | Values |
| --- | --- |
| `subjectType` | `user` or `group` |
| `subject` | For `user`: the Launchpad user id (`userId` from `GET /api/v1/me`). For `group`: the group name exactly as the IdP sends it in the groups claim. Matching is case sensitive. |
| `role` | One of the role values above |
| `scopeType` | `global`, `org_unit` or `project` |
| `scopeId` | Leave out for `global`. The org unit id or project id otherwise. |

`platform_admin` can only be bound at `global` scope. The same subject, role and scope can only be bound once.

## Settings

| Variable | Effect |
| --- | --- |
| `OIDC_GROUPS_CLAIM` | Claim that holds the user's groups. Default `groups`. |
| `LAUNCHPAD_ADMIN_GROUP` | IdP group whose members become global platform admins on startup. |
| `LAUNCHPAD_ADMIN_EMAIL` | The built-in local admin, always a global platform admin. |

Groups are read at sign-in. After changing someone's groups in the IdP, they need to sign in again.

## Example: teams managed by authentik groups

authentik sends group names in the `groups` claim by default. Create one group per team and role, then bind each group once:

| authentik group | Binding |
| --- | --- |
| `launchpad-admins` | Set `LAUNCHPAD_ADMIN_GROUP=launchpad-admins` (global `platform_admin`) |
| `launchpad-security` | `security_admin` at `global` |
| `launchpad-eng-leads` | `org_unit_admin` on the Engineering department |
| `launchpad-payments-devs` | `developer` on the Payments team |
| `launchpad-payments-approvers` | `approver` on the Payments team |

```sh
curl -X POST http://localhost:5173/api/v1/role-bindings \
  -H 'content-type: application/json' -b 'lp_session=<session cookie>' \
  -d '{"subjectType":"group","subject":"launchpad-payments-devs","role":"developer","scopeType":"org_unit","scopeId":"<payments team id>"}'
```

After that, adding or removing someone in authentik is all it takes to change their access.
