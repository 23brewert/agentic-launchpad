# Environments

Every install starts with four environments: dev, test, stage and prod. They are company defaults, not a fixed list. A platform admin can rename them, add others such as `qa` or `uat`, and choose which ones new projects get. Each project picks the environments it needs, so a small internal tool can run only dev and prod.

## Levels

Each environment sits on one of four levels: dev, test, stage or prod. The level decides how the environment is treated:

- **Gates and thresholds** are set per level (see [gates.md](gates.md)). A `uat` environment on the stage level uses the stage thresholds.
- **Quotas, placement and replicas** follow the level: catalog services run one replica on dev and test and are replicated on stage and prod.
- **Protections** follow the level too: prod promotions need `promotion.approve`, AI agents need human approval for prod, and auto-teardown policies are set per level.

A project has at most one environment per level. That keeps every rule above unambiguous, and it means existing gate history, waivers and policies keep working unchanged.

## Promotion order

Images promote through a project's environments in level order and skip the levels the project does not have:

| Project has | Promotion path |
| --- | --- |
| dev, test, stage, prod | dev, test, stage, prod |
| dev, prod | dev, prod |
| qa, uat, prod | qa (test level), uat (stage level), prod |

A new image is verified for the project's first environment. A runtime soak required before prod is observed in the environment just before prod, whichever level that is.

## Company environments

Admin > Environments lists what projects can choose from. Each entry has:

| Field | Meaning |
| --- | --- |
| Name | Lower case, up to 20 characters. Used in namespaces (`<project>-<name>`), API paths and tool calls. Cannot change once a project uses it. |
| Label | What the portal shows, such as `UAT`. |
| Level | dev, test, stage or prod. Cannot change once a project uses it. |
| New projects | Whether new projects get it by default. At most one default per level. |

The names `dev`, `test`, `stage` and `prod` are kept for their own levels. An environment that projects still use cannot be removed from the list; turn off its default instead so new projects stop getting it.

API: `GET /api/v1/environments` (any signed-in user or agent), `PUT /api/v1/admin/environments` and `DELETE /api/v1/admin/environments` (platform admins, `org.manage`; delete restores the four defaults).

## A project's environments

Pick environments when you create a project, in the portal or with `environments` on `POST /api/v1/projects` (for example `["dev", "prod"]`). Leave it out to get the company defaults.

Later, add one from the project page (`POST /api/v1/projects/:id/environments` with `{"name": "qa"}`) or remove one (`DELETE /api/v1/projects/:id/environments/:environmentId`). Removing needs `project.update`, is refused while a cluster agent still reports the environment (tear it down first), and keeps the project's gate history.

In launchpad.yaml, per-environment values such as `replicas: { dev: 1, prod: 3 }` are keyed by level, so the same file works whatever the company calls its environments.

Everywhere the API, MCP tools or portal take an environment, the name (`uat`) and the level (`stage`) both work. MCP agents can call `list_company_environments` and `add_environment`.

## Upgrading

Existing projects keep dev, test, stage and prod with the same namespaces. Their environments have no stored name and show the level's name. Nothing changes until an admin edits the company list.
