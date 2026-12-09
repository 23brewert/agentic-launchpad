# Release process

Code moves in one direction: `main` to `preview` to `rc` to `stable`.

| Branch | Purpose | What lands here | Tag |
| --- | --- | --- | --- |
| `main` | Integration. Default branch. | Every reviewed feature and fix | none; images are `X.Y.Z-main.<run>` (plus the moving `main`) |
| `preview` | Early access for testers | Promotions from `main` | `vX.Y.Z-preview.N` (prerelease) |
| `rc` | Release candidate, feature frozen | Promotions from `preview`, then fixes only | `vX.Y.Z-rc.N` (prerelease) |
| `stable` | Supported release | Promotions from `rc` | `vX.Y.Z` (images also `X.Y` and the moving `latest`) |

## Promoting

1. Run the **Promote** workflow (Actions tab) and pick the target branch. It opens a pull request from the branch one step earlier.
2. CI must pass. Merge with a **merge commit**, not squash, so the branches keep a shared history.
3. The **Release** workflow tags the merge and creates a GitHub release with generated notes, then builds, signs and publishes the container images for that tag (see [supply-chain.md](supply-chain.md#launchpads-images)). Last, it packages the Helm chart with the release version as both chart version and appVersion, pushes it to `oci://ghcr.io/23brewert/agentic-launchpad/charts/launchpad`, signs it with cosign, attests its provenance and attaches the `.tgz` to the GitHub release.

To rebuild the images of an existing release, run the **Images** workflow by hand with the tag.

## Fixes

Fix bugs on `main` first. If a fix is needed on `rc` or `stable` before the next promotion, cherry-pick the commit from `main` in a pull request against that branch. Never fix only on a release branch, or `main` will regress.

## Versions

The version is the `version` field in the root `package.json`. Bump it on `main` when a new release line starts. Releasing to `stable` fails if the tag `vX.Y.Z` already exists, which catches a missed bump.

Bump `version` and `appVersion` in `deploy/helm/launchpad/Chart.yaml` and `LAUNCHPAD_VERSION` in `packages/core/src/version.ts` in the same commit. The chart's images default to `appVersion`; the Helm chart check and a core test fail when they differ from `package.json`.

## Release checklist

Before promoting to `rc` or `stable`:

1. Move the "Unreleased" upgrade notes in [upgrading.md](upgrading.md#upgrade-notes) under the new version.
2. Confirm CI is green on the source branch, including the migration safety test.
3. Upgrade a staging install from the previous release by following [upgrading.md](upgrading.md), with cluster agents one minor behind, and check it.
4. Promote, then check that the Release workflow published the images, the chart and the GitHub release.

## Branch protection (repository settings)

Also enable **Settings > Actions > General > Allow GitHub Actions to create and approve pull requests** so the Promote workflow can open pull requests.

Recommended for all four branches: require a pull request, require the `typescript` and `go` checks to pass, block force pushes and deletion. For `rc` and `stable`, also require one approving review.
