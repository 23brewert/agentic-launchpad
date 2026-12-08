## What

<!-- What changes and why, in a few sentences. -->

## Upgrade safety

See docs/upgrading.md, "Change and release procedure". Tick what applies or write "n/a".

- [ ] Migrations only expand (no drop, rename, type change or new NOT NULL without a default), or carry the approval line and an upgrade note
- [ ] API, MCP tools, chart values and agent reports only add, or deprecate for one minor release first
- [ ] Anything an operator must act on has a line under "Unreleased" in docs/upgrading.md
- [ ] Version bump (releases only): package.json, Chart.yaml and packages/core/src/version.ts together

## Testing

<!-- What you ran locally and what you checked by hand. -->
