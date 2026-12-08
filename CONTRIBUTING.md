# Contributing

## Requirements

- Node.js 26 (current LTS) and pnpm 12 (`corepack enable`)
- Go 1.27 or newer for `agents/cluster-agent`

## Common commands

```sh
pnpm install
pnpm build       # build every package
pnpm typecheck   # TypeScript checks
pnpm lint        # ESLint
pnpm test        # Vitest
cd agents/cluster-agent && go test ./...
```

## Rules

- Every contribution is covered by the [Contributor License Agreement](CLA.md).
- Do not copy or link AGPL or other copyleft source into this repository. Copyleft services such as MinIO and Grafana Pyroscope are used only as separate, unmodified services.
- Keep UI copy plain: no em dashes and no emoji.
