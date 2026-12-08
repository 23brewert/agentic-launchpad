# Agentic Launchpad

A control plane that lets AI coding agents ship an app from source to a running, monitored Kubernetes deployment inside guardrails set by the organization.

- **Agents** connect through an MCP server and an org skill library.
- **People** use a REST API and a web portal.
- **Policy** shapes every action: approved images, mirrors, gate thresholds at company, team and project level, and RBAC with zero-trust defaults.
- **Images** are built on developer machines or in the org's CI, then verified by the platform before they can deploy.
- **Clusters** start with Rancher RKE2 and Fleet; cloud Kubernetes and cost-based placement come later.
- **Environments** dev, test, stage and prod, with quality, security and reliability gates between them.
- **Runtime monitoring** watches process, network and performance behavior before anything reaches prod.

See [docs/architecture.md](docs/architecture.md) for the design and roadmap.

## Repository layout

| Path | What it is |
| --- | --- |
| `apps/api` | REST API (Fastify). The single entry point to the core. |
| `apps/mcp-server` | MCP server over Streamable HTTP. Serves org skills today. |
| `apps/web` | Developer portal shell on the UI kit tokens, with light and dark themes. |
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
node apps/api/dist/index.js          # REST API on :8080
node apps/mcp-server/dist/index.js   # MCP server on :8081/mcp
pnpm -F @launchpad/web dev           # portal on :5173
```

## Status

Phase 0 (foundations). Authentication (OIDC with PingOne or authentik), persistence and the policy engine are next.

## License

[Apache License 2.0](LICENSE). Contributions are covered by the [CLA](CLA.md).
