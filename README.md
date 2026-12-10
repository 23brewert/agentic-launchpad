# Agentic Launchpad

A control plane that lets AI coding agents ship an app from source to a running, monitored Kubernetes deployment inside guardrails set by the organization.

- **Agents** connect through an MCP server and an org skill library.
- **People** use a REST API and a web portal.
- **Policy** shapes every action: approved images, mirrors, gate thresholds at company, team and project level, and RBAC with zero-trust defaults.
- **Images** are built on developer machines or in the org's CI, then verified by the platform before they can deploy.
- **Clusters** start with Rancher RKE2 and Fleet; cloud Kubernetes and cost-based placement come later.
- **Environments** dev, test, stage and prod, with quality, security and reliability gates between them.
- **Runtime monitoring** watches process, network and performance behavior before anything reaches prod.

See [docs/architecture.md](docs/architecture.md) for the design and roadmap, [docs/install.md](docs/install.md) to install it on a cluster, and [docs/release-process.md](docs/release-process.md) for how code moves from `main` to `preview`, `rc` and `stable`.

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/api` | REST API (Fastify). The single entry point to the core. |
| `apps/mcp-server` | MCP server over Streamable HTTP. Serves org skills today. |
| `apps/web` | Developer portal shell on the UI kit tokens, with light and dark themes. |
| `apps/docs` | Documentation site (Astro Starlight) for GitHub Pages: landing page and the guides in `docs/`. |
| `packages/db` | PostgreSQL schema, migrations (Drizzle) and repository: org tree, cost centers, projects, environments, audit log. |
| `packages/ui` | Design tokens from the Launchpad UI kit: CSS variables (light and dark) and typed TS. |
| `packages/core` | Shared types and Zod schemas: projects, environments, roles, thresholds. |
| `packages/deploy` | `launchpad.yaml` schema, Kubernetes and service catalog rendering per environment, Fleet GitOps output. See [docs/deploy.md](docs/deploy.md). |
| `agents/cluster-agent` | Go agent in each managed cluster: creates generated secrets and reports environment status, traffic and runtime findings. |
| `deploy/runtime` | Tetragon TracingPolicies and Hubble settings for runtime monitoring. See [docs/runtime.md](docs/runtime.md). |
| `skills/` | Org skills in `SKILL.md` format, served to agents. |
| `deploy/helm/launchpad` | Helm chart that installs Launchpad itself on RKE2 or any Kubernetes. See [docs/install.md](docs/install.md). |
| `deploy/terraform` | Easy install on AWS, Azure and Google Cloud, plus a module for any cluster. See [docs/terraform.md](docs/terraform.md). |
| `deploy/harness` | Harness CD pipeline that deploys Launchpad itself from its signed releases. See [docs/harness.md](docs/harness.md). |
| `docs/` | Architecture and design notes. |

## Documentation

The documentation site, https://23brewert.github.io/agentic-launchpad/, has an
overview of the project and every guide in [docs/](docs). It is built from this
repository by `apps/docs` and published from `main`.

## Installing

Start with [docs/prerequisites.md](docs/prerequisites.md): what infrastructure
Launchpad needs, what is optional, sizing, network access and setup order.
Then follow [docs/install.md](docs/install.md) to install the Helm chart, or [docs/terraform.md](docs/terraform.md) to create everything on AWS, Azure or Google Cloud with Terraform.

## Quick start

```sh
corepack enable
pnpm install
pnpm build
docker compose up -d                 # PostgreSQL 19 and authentik (http://localhost:9000)
cp .env.example .env                 # then set LAUNCHPAD_SECRET_KEY and LAUNCHPAD_ADMIN_PASSWORD
node --env-file=.env apps/api/dist/index.js   # REST API on :8080, applies migrations on start
node apps/mcp-server/dist/index.js   # MCP server on :8081/mcp
pnpm -F @launchpad/web dev           # portal on :5173
```

## Status

The first release (0.1) targets Rancher RKE2 and covers roadmap phases 0 to 2 plus the runtime sensors from phase 3. See the [roadmap](docs/architecture.md#roadmap).

In 0.1:

- **Sign-in and access.** OIDC (PingOne, authentik or any provider), a local admin with MFA, scoped RBAC on every API and MCP call, OAuth 2.1 for agents, and a tamper-evident audit log.
- **Agents ship through MCP.** Projects, policy, the service catalog, `launchpad.yaml` validation, compliance checks, image registration, gates, promotion, deploys and org skills.
- **Supply chain.** Image verification (signature, provenance, SBOM, scans) in the gate worker, an approved image allowlist and mirrors, Kyverno admission, and an upgrade policy rendered into each project's Renovate config.
- **Deploy and promote.** `launchpad.yaml` rendered to Kubernetes and catalog services and committed to Fleet. Environments with quality, security and reliability gates, thresholds at company, team and project level, waivers and prod approvals.
- **Clusters.** A cluster wizard, the Go cluster agent with a private CA option, independent or central Rancher control planes, secret stores, capacity monitoring and alerts, and capacity-aware placement.
- **Runtime.** Tetragon process and file findings, Hubble traffic and policy drops, a connection map, and a clean runtime soak as a prod gate.
- **Costs and lifecycle.** OpenCost spend by department, team, cost center and project, with budgets and forecasts. Auto-teardown with hibernate and wake.

Not in 0.1, planned next: Argo Rollouts canaries, DAST and load-test gates, the behavior diff between versions and AI triage of findings, continuous profiling, EKS, AKS and GKE connectors with Crossplane, and cost-scored placement across clouds.

## Sign-in

OIDC is the primary sign-in. Point `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` at PingOne (`https://auth.pingone.com/<environment-id>/as`), authentik, or any OIDC provider. The flow is authorization code with PKCE, state and nonce, and groups come from the `OIDC_GROUPS_CLAIM` claim.

A built-in local admin (`LAUNCHPAD_ADMIN_EMAIL`, `LAUNCHPAD_ADMIN_PASSWORD`, at least 14 characters) is created on first start for setup and break-glass access. It must enroll a TOTP authenticator on first sign-in, and every API call needs a session that passed MFA. Set `LAUNCHPAD_LOCAL_LOGIN=false` to turn it off.

Sessions are server-side, stored as SHA-256 hashes, and sent in an HttpOnly, SameSite=Lax cookie. Every sign-in attempt, allowed or denied, is written to the audit log.

The portal at `http://localhost:5173` checks the session on load and shows the sign-in page when there is none: a single sign-on button when OIDC is configured, and the local admin form when local login is on.

For local OIDC, register `http://localhost:5173/auth/callback` as the redirect URI (the Vite dev server proxies `/auth` and `/api` to the API on port 8080), and keep `LAUNCHPAD_APP_URL=http://localhost:5173`.

If your IdP uses a certificate from a private CA, Node must trust it. Either put Node flags before the script (`node --use-system-ca --env-file=.env apps/api/dist/index.js`; flags after the script path are passed to the app, not to Node), or point `NODE_EXTRA_CA_CERTS` at the CA certificate in PEM format.

## Access control

Every API call is checked against role bindings. A role is granted to a user or an IdP group at a scope (global, an org unit, or a project) and applies to everything beneath it. Roles: platform admin, security admin, org unit admin, project maintainer, developer, approver and viewer; see [docs/rbac.md](docs/rbac.md) for each role's permissions, binding fields and an authentik group example. Denied calls return 403 and are written to the audit log.

The local admin is a global platform admin. Set `LAUNCHPAD_ADMIN_GROUP` to make members of an IdP group platform admins too. Manage bindings on the portal's Access page, or at `/api/v1/role-bindings`.

The portal has screens for the organization tree (departments, teams, cost centers), projects with their four environments, and access. On an empty install, `LAUNCHPAD_DEMO_DATA=true` (the default in `.env.example`) adds an example company, teams, projects and group bindings so every screen has content. The Spend page shows month-to-date cost from OpenCost by department, team, cost center and project, with budgets and a month-end forecast; see [docs/costs.md](docs/costs.md). Admin pages cover branding (saved overrides sit on top of `LAUNCHPAD_BRAND_*`), approved images and registry mirrors, and the upgrade policy, which teams and projects can tighten and which Launchpad renders into each project's renovate.json ([docs/upgrade-policy.md](docs/upgrade-policy.md)), and secret stores that connect Vault, Akeyless, Infisical, Azure Key Vault, AWS, Google Cloud and other secret managers to every environment ([docs/secrets.md](docs/secrets.md)). It does nothing once a company exists; set it to `false` for real installs.

## Connecting agents

Agents sign in with OAuth. Launchpad has a built-in OAuth 2.1 authorization server for MCP clients, following the [MCP authorization spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization):

1. The client calls the MCP server, gets a 401 that points to the protected resource metadata, and from there finds Launchpad's authorization server metadata.
2. The client identifies itself with a Client ID Metadata Document URL, or registers dynamically.
3. A browser opens. The person signs in to the portal as usual (through the org's IdP, or the local admin) and approves the agent on a consent screen.
4. The client exchanges the code with PKCE (S256) for an access token bound to the MCP server URL, plus a refresh token that rotates on every use.

Tokens act as the person who approved them, with exactly their roles, and every call is checked and audited like theirs. People see and revoke their agents under Connect an agent. A reused authorization code or refresh token revokes the whole grant. The MCP server only accepts tokens Launchpad issued for it; it forwards them to the API, which treats the API and MCP server as one protected resource.

The same page has setup steps for Claude Code, the Claude app, ChatGPT, Codex CLI, VS Code, Cursor and Gemini CLI. It shows the MCP server URL from `LAUNCHPAD_MCP_URL`, which defaults to `/mcp` on `LAUNCHPAD_APP_URL`. In development the Vite server proxies `/mcp`, `/oauth` and the `/.well-known` OAuth documents, so agents only need `http://localhost:5173/mcp`. In production, route the same paths on the portal host: `/mcp` and `/.well-known/oauth-protected-resource` to the MCP server, `/oauth` and `/.well-known/oauth-authorization-server` to the API. Clients that connect from the vendor's cloud, such as the Claude app and ChatGPT, need a public https URL.

MCP tools today:

| Tool | What it does |
| --- | --- |
| `whoami` | The developer the agent acts for |
| `list_org_units`, `list_cost_centers` | Teams, departments and cost centers to pick from |
| `list_projects`, `get_project` | Projects the developer can read, with their environments |
| `create_project` | A project in a team with dev, test, stage and prod environments |
| `create_org_unit`, `create_cost_center` | Set up the company, departments, teams and cost centers (org admins) |
| `get_policy` | Build and runtime rules, allowed base images, and a project's gate thresholds |
| `get_service_catalog` | PostgreSQL, Redis and buckets an app can declare, with the variables they inject |
| `get_config_reference` | Every launchpad.yaml field, routing between services, common app shapes, a JSON Schema and examples (also `launchpad://config/reference`) |
| `validate_config` | Validates launchpad.yaml: each problem by path with a fix, and warnings for routing mistakes |
| `check_compliance` | Checks Dockerfiles, .dockerignore and launchpad.yaml against policy, and with a project id renovate.json against the upgrade policy, with a fix for each finding |
| `get_renovate_config` | The renovate.json a project's repository must carry, rendered from its upgrade policy |
| `get_lifecycle` | Whether auto-teardown warned or hibernated a project's environments, and when its renewal is due |
| `renew_project` | Confirms a project is still in use (recorded in the user's name) and wakes environments a lapsed renewal hibernated |
| `wake_environment` | Restores the last deployed version of a hibernated environment |
| `list_company_context`, `get_context_document` | The organization's own documents for agents (design guidelines, security rules, language and style) that apply to a project, with versions; also served as `launchpad://context/{id}` resources |
| `list_secret_stores` | The org's secret stores a project may use, with the key prefix per tier; agents declare secrets by name and never see values |
| `register_image`, `list_images`, `get_image` | Register a built, digest-pinned image for verification and see its evidence and history |
| `get_gate_status` | The gate verdict for an image and environment, with each check and the blocking ones |
| `promote` | Move an image to the next environment if its gate passes |
| `deploy`, `get_environments` | Deploy launchpad.yaml to an environment through GitOps, then see health and URLs |
| `get_connections` | An environment's connection map: what each workload talks to, on which port and protocol, and what network policy dropped |
| `list_skills`, `get_skill` | Org skills, also served as `skill://` resources |

Built-in skills: `launchpad-workflow` (the whole process), `ship-a-release` (build, sign, register, promote and deploy), `onboard-existing-app` (bring existing code in any language into compliance, changing only what policy needs), `multi-service-app` (front end and API, workers: how services reach each other and which are public), `check-capacity-before-deploy` (check that an environment fits before deploying, and what to do when it does not) and `containerize-app` (Dockerfile rules with notes for Node.js, Python, Go, Java, .NET, Rust, Ruby, PHP and static front ends). Compliance checks read the build files, never the source, so they work for any language. The same checks are on the REST API at `POST /api/v1/compliance/check` for CI.

## Security

Report vulnerabilities privately; see [SECURITY.md](SECURITY.md). How dependencies and CI are protected is in [docs/supply-chain.md](docs/supply-chain.md).

## Branding

The portal is white-label. It shows "Agentic Launchpad" by default; set these on the API to rebrand it:

| Variable | Example |
| --- | --- |
| `LAUNCHPAD_BRAND_NAME` | `Acme Deploy` |
| `LAUNCHPAD_BRAND_SHORT_NAME` | `Acme` |
| `LAUNCHPAD_BRAND_LOGO_URL` / `LAUNCHPAD_BRAND_LOGO_DARK_URL` | `https://cdn.example.com/logo.svg` |
| `LAUNCHPAD_BRAND_FAVICON_URL` | `/brand/favicon.svg` |
| `LAUNCHPAD_BRAND_ACCENT` / `LAUNCHPAD_BRAND_ACCENT_DARK` | `#0F766E` |
| `LAUNCHPAD_BRAND_SUPPORT_URL` | `https://help.example.com` |
| `LAUNCHPAD_BRAND_POWERED_BY` | `false` hides "Powered by Agentic Launchpad" |

URLs must be https or a path on the same host. Colors must be six-digit hex with at least 4.5:1 contrast against the surface and for button text, in each theme. Only the accent family follows the brand; status, neutral, type and chart colors stay fixed. An admin page for branding will store the same settings in the database later.

## License

[Apache License 2.0](LICENSE). Contributions are covered by the [CLA](CLA.md).
