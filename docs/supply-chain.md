# Supply chain protection for this repository

How Agentic Launchpad protects its own build. Protection for apps hosted on Launchpad is described in the architecture doc.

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

Signed release images with an SBOM and build provenance come with the image build PR.

## One-time setup for maintainers

These are repository settings, not files, so they have to be turned on in GitHub:

1. Install the [Renovate GitHub app](https://github.com/apps/renovate) on this repository. It reads `renovate.json` and opens an onboarding PR first.
2. Under Settings, Advanced Security, turn on the Dependency graph, Dependabot alerts and Private vulnerability reporting. Renovate reads the alerts to raise security PRs. Leave Dependabot security updates off so Renovate is the only bot opening fix PRs.
3. Branch protection on `main` requires an approving review, which also blocks auto-merge. To let security patches merge on their own, either install the [renovate-approve app](https://github.com/apps/renovate-approve) so Renovate PRs get an approval, or exempt the Renovate app from the review rule with a ruleset bypass. Required status checks still apply.
4. Make the `typescript`, `go` and OSV-Scanner pull request checks required on `main`.
