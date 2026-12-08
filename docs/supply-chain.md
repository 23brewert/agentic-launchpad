# Supply chain protection for this repository

How Agentic Launchpad protects its own build. Apps hosted on Launchpad get the same controls through the org's upgrade policy, described in [upgrade-policy.md](upgrade-policy.md).

## What runs automatically

| Control | Where | What it does |
| --- | --- | --- |
| Release-age hold | `pnpm-workspace.yaml` (pnpm 12 default), `renovate.json` | New package versions are not installed or proposed until they are a few days old, the window in which most hijacked releases are found and pulled. Security fixes skip the wait. |
| Renovate | `renovate.json` | Opens update PRs on Monday mornings and security fix PRs as soon as an advisory appears (GitHub Advisory Database and OSV.dev). Pins every GitHub Action to a commit SHA and keeps the pins current. |
| Auto-merge for security patches | `renovate.json` | A security fix that is a patch-level upgrade merges on its own once required checks pass. Minor and major upgrades, and all routine updates, wait for review. |
| OSV-Scanner | `.github/workflows/osv-scanner.yml` | Fails a pull request that adds a dependency with a known vulnerability or a known malicious package. Scans `main` daily. |
| OpenSSF Scorecard | `.github/workflows/scorecard.yml` | Grades pinned dependencies, token permissions, branch protection and more each week. Findings appear under Security, Code scanning. |
| Pinned, least-privilege CI | `.github/workflows/` | Every action is pinned to a full commit SHA. Workflows default to read-only tokens and checkouts do not keep credentials. |
| Build scripts off by default | `pnpm-workspace.yaml` | pnpm only runs install scripts for packages listed in `allowBuilds`. |
| Signed images with SBOM and provenance | `.github/workflows/images.yml` | Builds every Launchpad image from digest-pinned bases, signs it with cosign (keyless, through GitHub's OIDC token) and attaches an SPDX SBOM (Syft) and SLSA build provenance as attestations. Pull requests build without pushing. |
| Container rules | `packages/compliance/src/repo-dockerfiles.test.ts` | Launchpad's own Dockerfiles must pass the same checks it applies to hosted apps: digest-pinned bases, a base image label, a numeric non-root user and no secrets. |

## Launchpad's images

| Image | Dockerfile | Platforms |
| --- | --- | --- |
| `ghcr.io/23brewert/agentic-launchpad/api` | `apps/api/Dockerfile` | amd64, arm64 |
| `ghcr.io/23brewert/agentic-launchpad/gate-worker` | `apps/api/worker.Dockerfile` | amd64 |
| `ghcr.io/23brewert/agentic-launchpad/mcp-server` | `apps/mcp-server/Dockerfile` | amd64, arm64 |
| `ghcr.io/23brewert/agentic-launchpad/web` | `apps/web/Dockerfile` | amd64, arm64 |
| `ghcr.io/23brewert/agentic-launchpad/cluster-agent` | `agents/cluster-agent/Dockerfile` | amd64, arm64 |

Tags:

- `main` and `sha-<commit>` for every push to `main`.
- `X.Y.Z-preview.N`, `X.Y.Z-rc.N` and `X.Y.Z` for each release (the Git tag without the `v`), plus `X.Y` for stable releases. The Release workflow calls the image workflow right after it creates the tag.

The gate worker is amd64 only for now: its scanners are compiled in the image, which takes too long under arm64 emulation.

## Verifying Launchpad images

Every published image is signed by the `images.yml` workflow of this repository. Check the signature with [cosign](https://docs.sigstore.dev/cosign/system_config/installation/):

```sh
IMAGE=ghcr.io/23brewert/agentic-launchpad/api:0.1.0
cosign verify "$IMAGE" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/23brewert/agentic-launchpad/\.github/workflows/images\.yml@refs/heads/(main|preview|rc|stable)$'
```

Check the build provenance and the SBOM with the [GitHub CLI](https://cli.github.com/):

```sh
# SLSA build provenance: built by this repository's image workflow
gh attestation verify "oci://$IMAGE" --repo 23brewert/agentic-launchpad \
  --signer-workflow 23brewert/agentic-launchpad/.github/workflows/images.yml

# SPDX SBOM, saved to sbom.spdx.json
gh attestation verify "oci://$IMAGE" --repo 23brewert/agentic-launchpad \
  --predicate-type https://spdx.dev/Document/v2.3 \
  --format json --jq '.[0].verificationResult.statement.predicate' > sbom.spdx.json
```

The Helm chart is signed by the `release.yml` workflow:

```sh
cosign verify ghcr.io/23brewert/agentic-launchpad/charts/launchpad:0.1.0 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/23brewert/agentic-launchpad/\.github/workflows/release\.yml@refs/heads/(preview|rc|stable)$'
```

Tags can move; digests cannot. Resolve the digest once (`docker buildx imagetools inspect "$IMAGE"`), verify `ghcr.io/...@sha256:<digest>`, and deploy that digest (the Helm chart takes `<component>.image.digest`).

Launchpad's own gate worker can check these images too. Add this to its trust policy:

```json
{
  "kind": "keyless",
  "identityRegexp": "^https://github\\.com/23brewert/agentic-launchpad/\\.github/workflows/images\\.yml@refs/heads/(main|preview|rc|stable)$",
  "issuer": "https://token.actions.githubusercontent.com"
}
```

## One-time setup for maintainers

These are repository settings, not files, so they have to be turned on in GitHub:

1. Install the [Renovate GitHub app](https://github.com/apps/renovate) on this repository. It reads `renovate.json` and opens an onboarding PR first.
2. Under Settings, Advanced Security, turn on the Dependency graph, Dependabot alerts and Private vulnerability reporting. Renovate reads the alerts to raise security PRs. Leave Dependabot security updates off so Renovate is the only bot opening fix PRs.
3. Branch protection on `main` requires an approving review, which also blocks auto-merge. To let security patches merge on their own, either install the [renovate-approve app](https://github.com/apps/renovate-approve) so Renovate PRs get an approval, or exempt the Renovate app from the review rule with a ruleset bypass. Required status checks still apply.
4. Make the `typescript`, `go` and OSV-Scanner pull request checks required on `main`.
