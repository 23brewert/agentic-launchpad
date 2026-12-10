# Architecture

Agentic Launchpad is a control plane with one REST API at its center. Agents reach it through the MCP server, people through the web portal and CLI, and the core drives connectors that talk to source hosts, registries and clusters.

## Core loop

1. **Ask.** An agent calls an MCP tool such as `deploy` with a repo and intent.
2. **Shape.** The policy engine returns the org's instructions and hard rules for that project and environment.
3. **Build.** The image is built on the developer machine or in the org's CI from a platform template, signed, and pushed to the org's chosen registry.
4. **Verify.** The platform checks the signature, SBOM and base image against the allowlist and scans the digest. Only verified digests can deploy.
5. **Place.** The connector provisions the namespace and the services the agent asked for in `launchpad.yaml`.
6. **Promote.** The same digest moves dev, test, stage, prod only when its quality, security and reliability gates pass.
7. **Watch.** Runtime sensors record process, network and performance behavior, and findings feed back into the gates.

![Architecture: agents and people use the Launchpad control plane, which deploys to RKE2 clusters through Fleet](images/architecture-light.svg#gh-light-mode-only)
![Architecture: agents and people use the Launchpad control plane, which deploys to RKE2 clusters through Fleet](images/architecture-dark.svg#gh-dark-mode-only)

## Components

| Component | Responsibility |
| --- | --- |
| MCP server | Tools, resources and prompts for agents; serves org skills. OAuth per the MCP authorization spec. |
| REST API | The single door to the core. OpenAPI 3.1 under `/api/v1`. Every write is audited. |
| Policy engine | Org, department, team, project and environment layers. Instructions for agents plus OPA rules; Kyverno enforces the same rules in clusters. |
| Workflow engine | Temporal workflows for register, deploy, promote and approvals. |
| Placement engine | Filters clusters by policy and capability, scores by cost and headroom, explains its choice. |
| Gates and findings | Quality, security and reliability checks per environment; one findings schema for every source. |
| Connectors | Source (GitHub, GitLab, Bitbucket), registry (GHCR, GitLab, JFrog Artifactory), cluster (Rancher RKE2 with Fleet; EKS, AKS, GKE later). |
| Cluster agent (Go) | Runs in each cluster: capacity, cost, namespaces, runtime findings. |
| Web portal | Projects, environments, gates, findings, costs, policy and admin pages. |

## Identity and access

- OIDC is primary: PingOne for business deployments, authentik for local development. A local admin account exists for first setup and break-glass use, with MFA and audit.
- Hierarchy: company, department, team, project. Every project has a cost center for quotas, budgets and spend reporting.
- RBAC roles: platform admin, security admin, department or team admin, project maintainer, developer, approver, viewer. Checked on every API and MCP call. Bindings live in PostgreSQL and inherit down the org tree; the authorizer sits behind one interface so it can move to OpenFGA if relationships outgrow it. Agents never exceed the developer they act for.
- Zero trust: short-lived tokens, workload identity for services, mutual TLS, default-deny network policy, least-privilege service accounts, step-up MFA for prod promotions and waivers, append-only audit of every allow and deny.

## Gate thresholds

Thresholds are set at three levels: company, team and project. A lower level may always tighten a threshold; it may loosen one only where the level above marks it overridable. `packages/core` implements this merge in `mergeThresholds`.

Image verification, gate checks, promotion and waivers are described in [gates.md](gates.md).

## Upgrade policy

Hosted apps take dependency and base image upgrades through Renovate, under an upgrade policy set at the same three levels as thresholds: release-age hold, auto-merge level, required checks, the response to compromised versions, schedule and grouping. Launchpad renders the effective policy into each project's renovate.json, the compliance check compares the repository's file with it, and promotion gates block (or warn about) images that contain known malicious package versions. See [upgrade-policy.md](upgrade-policy.md).

## Builds, images and mirrors

- Builds run on developer machines or in CI (GitHub Actions, GitLab CI, Bitbucket Pipelines, Harness CI), chosen in org settings. Dev-machine builds reach dev and test only by default.
- Images go to the source host's registry or to a purpose-built one such as JFrog Artifactory, per org settings.
- Admins manage approved images and versions, and registry mirrors (recorded in Launchpad; nodes pull through them once RKE2 `registries.yaml` names them, see integrations.md).

## Branding

The product is white-label. It is branded "Agentic Launchpad" by default; an org can set its own product name, logos for light and dark themes, favicon, accent colors and support link. Settings come from `LAUNCHPAD_BRAND_*` environment variables today and from an admin page later, are validated (https or same-host URLs, hex colors), and are served publicly at `/api/v1/branding` so the sign-in page can use them. A custom name shows "Powered by Agentic Launchpad" unless the admin turns it off. The default monogram logo and favicon are used only while the product name is the default: set `LAUNCHPAD_BRAND_LOGO_URL` (and the dark and favicon variants) or a custom name and the portal stops showing them. The docs site keeps its own logo in `apps/docs/src/assets/brand/`; a fork replaces those files and keeps the diagrams.

## Service catalog

The platform publishes the services it can run (for example PostgreSQL, Redis, buckets, ingress). The agent writes `launchpad.yaml` naming what the app needs; the platform validates it against policy and provisions each service with in-cluster operators.

## Runtime monitoring

Cilium with Hubble for network flows, Tetragon for process and file events, OpenTelemetry and continuous profiling for performance. Promotion to prod compares the new version's behavior with the current prod version and requires review for new egress, binaries or privileges. The first part is in place: the cluster agent reports traffic, Tetragon findings and Hubble policy drops per environment, and prod gates can require a clean runtime soak in stage ([runtime.md](runtime.md)).

## Roadmap

Release 0.1 covers phases 0 to 2 on RKE2, without canaries, and the runtime sensors and runtime soak gate from phase 3. The rest of phase 3 and phase 4 follow in later releases.

| Phase | Scope | Exit gate |
| --- | --- | --- |
| 0. Foundations | Monorepo, CI, OIDC, Postgres, REST API and MCP skeletons, skills | An agent connects with OAuth and reads org policy |
| 1. Golden path to dev | Org tree, CI build templates, image verification, allowlist, `launchpad.yaml`, RKE2 deploy via Fleet, first portal views | One MCP call takes a sample app from repo to a running dev URL |
| 2. Gates and promotion | Test, stage, prod; three-level thresholds; waivers; approvals; canaries | A sample app reaches prod only through passing gates |
| 3. Runtime security | Flows, process events, profiling, behavior diff, AI triage | The behavior diff blocks a seeded malicious build |
| 4. Cloud and cost placement | EKS, AKS, GKE; Crossplane; OpenCost scoring. Spend reporting and budgets from OpenCost are in place ([costs.md](costs.md)). | Placement picks the cheapest compliant cluster and explains why |

## Licensing

Apache 2.0 with a CLA so the project can relicense later. AGPL components (MinIO, Grafana Pyroscope) run as separate, unmodified services that are only configured; their source is never copied or linked.
