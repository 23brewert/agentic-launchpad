# Agentic Launchpad

A control plane that lets AI coding agents ship an app from source to a running, monitored Kubernetes deployment inside guardrails set by the organization.

- **Agents** connect through an MCP server and an org skill library.
- **People** use a REST API and a web portal.
- **Policy** shapes every action: approved images, mirrors, gate thresholds at company, team and project level, and RBAC with zero-trust defaults.
- **Images** are built on developer machines or in the org's CI, then verified by the platform before they can deploy.
- **Clusters** start with Rancher RKE2 and Fleet; cloud Kubernetes and cost-based placement come later.
- **Environments** dev, test, stage and prod, with quality, security and reliability gates between them.
- **Runtime monitoring** watches process, network and performance behavior before anything reaches prod.

See [docs/architecture.md](docs/architecture.md) for the design and roadmap, and [docs/release-process.md](docs/release-process.md) for how code moves from `main` to `preview`, `rc` and `stable`.

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/api` | REST API (Fastify). The single entry point to the core. |
| `apps/mcp-server` | MCP server over Streamable HTTP. Serves org skills today. |
| `apps/web` | Developer portal shell on the UI kit tokens, with light and dark themes. |
| `packages/db` | PostgreSQL schema, migrations (Drizzle) and repository: org tree, cost centers, projects, environments, audit log. |
| `packages/ui` | Design tokens from the Launchpad UI kit: CSS variables (light and dark) and typed TS. |
| `packages/core` | Shared types and Zod schemas: projects, environments, roles, thresholds. |
| `packages/deploy` | `launchpad.yaml` schema, Kubernetes and service catalog rendering per environment, Fleet GitOps output. See [docs/deploy.md](docs/deploy.md). |
| `agents/cluster-agent` | Go agent that will run in each managed cluster. |
| `skills/` | Org skills in `SKILL.md` format, served to agents. |
| `docs/` | Architecture and design notes. |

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

Phase 0 (foundations). PostgreSQL persistence, sign-in (OIDC plus a local admin with MFA) and RBAC are in. OAuth for the MCP server is next.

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

The portal has screens for the organization tree (departments, teams, cost centers), projects with their four environments, and access. On an empty install, `LAUNCHPAD_DEMO_DATA=true` (the default in `.env.example`) adds an example company, teams, projects and group bindings so every screen has content. Admin pages cover branding (saved overrides sit on top of `LAUNCHPAD_BRAND_*`), approved images and registry mirrors, and the company upgrade policy. It does nothing once a company exists; set it to `false` for real installs.

## Connecting agents

Signed-in users find setup steps for Claude Code, the Claude app, ChatGPT, Codex CLI, VS Code, Cursor and Gemini CLI under Connect an agent in the portal. The page shows the MCP server URL from `LAUNCHPAD_MCP_URL`, which defaults to `/mcp` on `LAUNCHPAD_APP_URL` (the Vite dev server proxies `/mcp` to the MCP server on port 8081). Clients that connect from the vendor's cloud, such as the Claude app and ChatGPT, need a public https URL.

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
