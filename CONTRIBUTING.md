# Contributing

## Requirements

- Node.js 26 (current LTS) and pnpm 12 (`corepack enable`)
- Go 1.27 or newer for `agents/cluster-agent`
- Docker, for local PostgreSQL (`docker compose up -d`). Tests use an in-process PostgreSQL (PGlite) and need no server.

## Common commands

```sh
pnpm install
pnpm build       # build every package
pnpm typecheck   # TypeScript checks
pnpm lint        # ESLint
pnpm test        # Vitest
cd agents/cluster-agent && go test ./...
```

## Database changes

Edit `packages/db/src/schema.ts`, then run `pnpm -F @launchpad/db db:generate` and commit the new migration in `packages/db/drizzle`. Never edit a migration that has been merged.

Migrations must keep the previous minor release working: add, never drop, rename or reshape in one step. `packages/db/src/migrations.test.ts` enforces it. See [Database migrations](docs/upgrading.md#database-migrations).

## Upgrades and releases

Every change follows the [change and release procedure](docs/upgrading.md#change-and-release-procedure): backward-compatible migrations, APIs and agent reports, upgrade notes for anything an operator must do, and versions bumped together. The pull request template lists the checks.

## Rules

- Every contribution is covered by the [Contributor License Agreement](CLA.md).
- Do not copy or link AGPL or other copyleft source into this repository. Copyleft services such as MinIO and Grafana Pyroscope are used only as separate, unmodified services.
- Keep UI copy plain: no em dashes and no emoji.
