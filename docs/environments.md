# Environments

Every install starts with four environments: dev, test, stage and prod. They are company defaults, not a fixed list. A platform admin can rename them, add as many others as the company uses (`qa`, `sit`, `uat`, `perf`, `prod-eu`), put them in the company's promotion order, and choose which ones new projects get. Each project picks any number of them, so a small internal tool can run only dev and prod while a regulated app runs dev, qa, sit, uat and prod.

## Levels

Each environment sits on one of four levels: dev, test, stage or prod. The level decides how the environment is treated:

- **Gates and thresholds** are set per level (see [gates.md](gates.md)). A `uat` environment on the stage level uses the stage thresholds.
- **Quotas, placement and replicas** follow the level: catalog services run one replica on dev and test and are replicated on stage and prod.
- **Protections** follow the level too: prod promotions need `promotion.approve`, AI agents need human approval for prod, and auto-teardown policies are set per level.

Several environments can share a level. `qa` and `sit` can both sit on test: both use the test thresholds, quotas and protections, and images still pass through each of them in turn. Waivers and threshold layers are set per level, so a waiver for the test level covers both.

## Promotion order

The company list is ordered, and images promote down it through the environments each project has. Levels never go backwards along the list (a test environment cannot come after a stage one); within a level the admin sets the order with the Up and Down buttons on Admin > Environments.

| Company list                     | Project has             | Promotion path          |
| -------------------------------- | ----------------------- | ----------------------- |
| dev, test, stage, prod           | all four                | dev, test, stage, prod  |
| dev, test, stage, prod           | dev, prod               | dev, prod               |
| dev, qa, sit, uat, prod          | qa, sit, prod           | qa, sit, prod           |
| dev, qa, sit, uat, prod, prod-eu | dev, uat, prod, prod-eu | dev, uat, prod, prod-eu |

A new image is verified for the project's first environment. A promotion names the next environment; anything else is refused with the environment it can move to. A runtime soak required before prod is observed in the environment just before it.

Image history tracks environments by name: each evaluation and promotion records the environment as well as its level, and `currentEnvironment` on an image says where it is. Changing the company order reorders existing projects to match.

## Company environments

Admin > Environments lists what projects can choose from. Each entry has:

| Field        | Meaning                                                                                                                                                                                                   |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Name         | Lower case, up to 20 characters. Used in namespaces (`<project>-<name>`), GitOps paths (`projects/<project>/<name>`), Fleet names, hosts, API paths and tool calls. Cannot change once a project uses it. |
| Label        | What the portal shows, such as `UAT`.                                                                                                                                                                     |
| Level        | dev, test, stage or prod. Cannot change once a project uses it.                                                                                                                                           |
| New projects | Whether new projects get it by default. Any number can be defaults, at least one must be.                                                                                                                 |

The names `dev`, `test`, `stage` and `prod` are kept for their own levels. An environment that projects still use cannot be removed from the list; turn off its default instead so new projects stop getting it.

The list holds up to 40 environments. API: `GET /api/v1/environments` (any signed-in user or agent), `PUT /api/v1/admin/environments` and `DELETE /api/v1/admin/environments` (platform admins, `org.manage`; delete restores the four defaults).

## A project's environments

Pick environments when you create a project, in the portal or with `environments` on `POST /api/v1/projects` (for example `["dev", "prod"]`). Leave it out to get the company defaults.

Later, add one from the project page (`POST /api/v1/projects/:id/environments` with `{"name": "qa"}`) or remove one (`DELETE /api/v1/projects/:id/environments/:environmentId`). Removing needs `project.update`, is refused while a cluster agent still reports the environment (tear it down first), and keeps the project's gate history.

In launchpad.yaml, per-environment values such as `replicas: { dev: 1, prod: 3 }` are keyed by level, so the same file works whatever the company calls its environments.

## Names in hosts, paths and secrets

Each environment gets its own namespace, GitOps folder and Fleet GitRepo, named after the environment: `orders-sit`, `projects/orders/sit`, `orders-sit.yaml`. Hosts carry the name too (`api-orders-sit.example.com`); only the environment named `prod` gets the short host (`api-orders.example.com`), so `prod-eu` is `api-orders-prod-eu.example.com`.

In secret store key prefixes, `{tier}` is the environment name, so `{project}/{tier}/` reads `orders/sit/` for sit and `orders/test/` for an environment named test. Two environments on one level never share secrets by accident.

## Naming an environment in calls

Everywhere the API, MCP tools or portal take an environment, the name (`uat`) works. The level (`stage`) works too while the project has only one environment on it; when it has several, the call is refused with the names to choose from. MCP agents can call `list_company_environments` and `add_environment`.

## Upgrading

Existing projects keep dev, test, stage and prod with the same namespaces. Their environments have no stored name and show the level's name. Nothing changes until an admin edits the company list.
