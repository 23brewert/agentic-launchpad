# AI agent guardrails

Agents reach Launchpad through the MCP server with an OAuth token that a person
approved. They act as that person: the same roles, the same audit log. On top
of that, these guardrails apply only to agent requests.

## What an agent can never do

Some steps need a person even when the user's roles allow them: approving
promotions to prod, waivers, role bindings, thresholds, alert routing, budgets,
secret stores, base images, cluster administration, the agent policy itself,
approving an agent's request, setting environment inputs and overriding a
capacity refusal. The API answers `403 human_only` with a message the agent
passes to the user. See [rbac.md](rbac.md#actions-only-a-person-can-take).

## Approval before deploying

Deploys an agent asks for in the tiers listed under **Require approval**
(prod by default) are held:

1. The deploy answers `202` with an approval id and a portal link. Nothing is
   committed.
2. The request shows on the **Approvals** page and in `list_approvals`. It
   holds the full launchpad.yaml so the reviewer sees exactly what will run.
3. A person with `project.deploy` on the project approves or rejects it, with
   a reason. With **Separate approver** on (the default), the user the agent
   acted for cannot approve their own agent's request; turn it off on a
   single-person install.
4. Approving runs the deploy at once, as the approver. The GitOps commit names
   the approval id. The request then shows `executed` or `failed`.
5. Pending requests expire after the approval window (24 hours by default).

## Limits

- **Requests per minute** for each agent client and user (default 120), per
  API replica. Over the limit the agent gets `429` with a wait time.
- **Deploys per hour** for each agent client and user (default 30).
- Every person also has an overall API limit
  (`LAUNCHPAD_RATE_LIMIT_PER_MINUTE`, default 600).

## Kill switch

**Admin, Agents, Pause all agents** refuses every agent request at once with
the reason you give, until you turn agents back on. Tokens stay valid, so
nobody has to reconnect afterwards. To end every agent's access for good, use
**Revoke all agent tokens**: each user must approve their agents again.

Both need `agent.manage` (platform and security admins), are audited as
`agents.pause`, `agents.resume` and `agents.revoke_all`, and cannot be done by
an agent.

## Every call is audited

Each request made with an agent token is written to the audit log with the
MCP tool's name (`mcp.deploy`, `mcp.list_projects`), the OAuth client, the
route, the status and the duration. Refusals (`401`, `403`) are recorded as
`deny`. See [audit.md](audit.md).

## API

| Method and path | Permission |
| --- | --- |
| `GET`, `PUT /api/v1/admin/agent-policy` | `agent.manage` |
| `POST /api/v1/admin/agent-tokens/revoke-all` | `agent.manage` |
| `GET /api/v1/agent-approvals?state=pending` | Approvals in projects the caller can read |
| `GET /api/v1/agent-approvals/:id` | `project.read` |
| `POST /api/v1/agent-approvals/:id/approve`, `/reject` | `project.deploy`, people only |

The policy fields: `enabled`, `pausedReason`, `requireApprovalTiers`,
`ratePerMinute`, `deploysPerHour`, `separateApprover`, `approvalTtlHours`.
