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
| `agents/cluster-agent` | Go agent that will run in each managed cluster. |
| `skills/` | Org skills in `SKILL.md` format, served to agents. |
| `docs/` | Architecture and design notes. |

## Quick start

```sh
corepack enable
pnpm install
pnpm build
docker compose up -d                 # PostgreSQL 19 on 127.0.0.1:5432
cp .env.example .env
DATABASE_URL=postgres://launchpad:launchpad-dev-only@127.0.0.1:5432/launchpad \
  node apps/api/dist/index.js        # REST API on :8080, applies migrations on start
node apps/mcp-server/dist/index.js   # MCP server on :8081/mcp
pnpm -F @launchpad/web dev           # portal on :5173
```

## Status

Phase 0 (foundations). PostgreSQL persistence is in. Sign-in (OIDC with PingOne or authentik, plus a local admin), RBAC and OAuth for the MCP server are next.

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
