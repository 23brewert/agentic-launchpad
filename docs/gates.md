# Image gates and promotion

The platform never builds application images. Developers build them on their machines or in the org's CI (GitHub Actions, GitLab CI, Bitbucket Pipelines, Harness CI) and push them to the source host's registry or to a registry such as JFrog Artifactory. The platform verifies each image by digest and decides whether it may enter an environment.

## Flow

1. **Register.** `POST /api/v1/projects/:id/images` with `{"ref": "ghcr.io/acme/orders:1.4.0@sha256:..."}`. Only digest-pinned references are accepted. An evaluation for the project's first environment (normally dev) is queued.
2. **Verify.** The gate worker (`node apps/api/dist/worker.js`) claims the evaluation and runs `@launchpad/verifier`: cosign signature, SLSA provenance, attested or generated SBOM, Trivy or Grype scan of that SBOM, base image annotations, and the CI metrics and policy attestations. Tool failures never crash the worker; they become failing checks.
3. **Evaluate.** `evaluateGate` in `@launchpad/core` compares the evidence with the effective thresholds for the tier, the base image allowlist and approved waivers. A passing dev evaluation admits the image to dev.
4. **Promote.** `POST /api/v1/projects/:id/promotions` with `{"imageId", "to"}`. Images move one environment at a time, in the company's environment order, through the environments the project has: a project with only dev and prod promotes dev to prod, and one with qa and sit (both on the test level) goes qa, then sit. `to` is the environment's name (`sit`), or its level (`test`) when the project has only one environment on it. The gate for the target environment's level is evaluated from stored evidence with today's thresholds, allowlist and waivers. A failure returns `409 gate_failed` with the blocking checks and is recorded as a denied audit event. Evidence older than `LAUNCHPAD_GATE_EVIDENCE_MAX_AGE_HOURS` (default 24) is collected again first and the call returns `202 evaluating`.

`GET /api/v1/projects/:id/images/:imageId/gates/:tier` previews a tier's gate without promoting, so agents can fix problems before they ask.

![Promotion gates between dev, test, stage and prod](images/promotion-gates-light.svg#gh-light-mode-only)
![Promotion gates between dev, test, stage and prod](images/promotion-gates-dark.svg#gh-dark-mode-only)

## Running the worker

The worker ships as its own image, built from `apps/api/worker.Dockerfile`: Node 26 plus cosign, syft, grype, trivy and crane, compiled from source with every module checked against the Go checksum database. It runs as uid 10001 and needs `DATABASE_URL` and `LAUNCHPAD_VERIFIER_CONFIG` (a trust policy file, see `packages/verifier/README.md`). Mount a volume at `/home/launchpad/.cache` to keep scanner databases between restarts, and point `TRIVY_DB_REPOSITORY` at a mirror in air-gapped clusters. Run as many replicas as needed; evaluations are claimed with `SKIP LOCKED`.

```sh
docker build -f apps/api/worker.Dockerfile -t launchpad-gate-worker .
```

CI builds the image on every pull request and checks that each tool runs in it.

## Checks

| Check | Category | Fact |
| --- | --- | --- |
| `security.signature_required` | security | cosign signature from a trusted identity |
| `security.provenance_required` | security | SLSA provenance verified |
| `security.ci_build_required` | security | provenance builder is a CI system, not a developer machine |
| `security.sbom_required` | security | CycloneDX or SPDX SBOM attested or generated |
| `security.base_image_allowlisted` | security | base image matches an allowlist rule |
| `security.vulns.critical`, `.high`, `.medium` | security | vulnerability counts |
| `security.vulns.fixable_critical`, `.fixable_high` | security | counts with a fixed version available |
| `quality.semver_tag` | quality | the tag the image was registered with is a semantic version, see [Versioning](#versioning) |
| `quality.*`, `reliability.*` | quality, reliability | numbers CI attests, for example `quality.coverage_pct` |
| `security.known_compromised` | security | no SBOM component matches an OSV `MAL-` malicious package advisory; blocks or only warns as the project's upgrade policy says ([upgrade-policy.md](upgrade-policy.md)) |
| `policy:<id>` | any | results from the policy attestation |
| `reliability.runtime_soak_hours`, `security.runtime_findings_*`, `security.runtime_egress_denied` | reliability, security | observed in the tier below by runtime monitoring, never from CI; see [runtime.md](runtime.md) |

A key with an `@tier` suffix, such as `security.vulns.critical@prod`, applies only to that tier and wins over the unscoped key. A threshold with no matching evidence fails, with one exception: a missing CI metrics attestation (`quality.*` and `reliability.*` keys from CI) only warns in dev, so a first build can land there. When the attestation is present, its numbers are enforced in dev too.

### Attach test results

Launchpad reads numbers, not report files. CI counts the results and attests them to the image digest, signed by the same trusted identity as the image:

- predicate type `https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1`
- predicate `{"metrics":{"quality.tests_failed":0,"quality.coverage_pct":81.5}}`; keys start with `quality.`, `reliability.` or `security.` and values are finite numbers

```sh
echo '{"metrics":{"quality.tests_failed":0}}' > metrics.json
cosign attest --yes --type https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1 \
  --predicate metrics.json registry.example.com/team/app@sha256:...
```

The `ship-a-release` skill has a GitHub Actions step that derives the count from the test runner's output. After attaching to an image that is already registered, register it again to re-verify.

## Platform policies (Kyverno)

Besides what CI attests, the worker runs the organization's own Kyverno `ValidatingPolicy` resources with `evaluation.mode: JSON` against an `ImageGateSubject` document it builds from verified facts: the project's slug and repository, the image's OCI config (user, ports, labels, entrypoint, and environment variable names only, never values), signature, provenance, SBOM packages with licenses, vulnerability counts and base image. Each policy becomes a check named `policy:kyverno/<policy name>`; its category comes from the annotation `gates.launchpad/category` (`quality`, `security` or `reliability`, default security). If Kyverno cannot run, the check `policy:kyverno/engine` fails, so the gate fails closed. CI attestations cannot report results under the `kyverno/` prefix; the verifier drops them.

Point the verifier at policy directories with `"policies": {"dirs": ["/etc/launchpad/policies/gates"]}`. The worker image ships these defaults in that directory:

| Policy | Category | Rule |
| --- | --- | --- |
| `image-runs-as-non-root` | security | `USER` is set and is not root or 0 |
| `no-secrets-in-image-env` | security | no `ENV` name looks like a password, token or key |
| `built-from-project-repo` | security | verified provenance names the project's repository |
| `image-has-source-label` | quality | `org.opencontainers.image.source` label is set |
| `no-denied-licenses` | quality | no SBOM package is AGPL-3.0 or SSPL-1.0 (edit the list for your legal policy) |

Sample subjects that pass and fail every default policy are in `policies/gates/tests`; CI runs Kyverno on both. The same policies language is what Kyverno enforces at admission in clusters, so one team writes both.

## Thresholds

Layers are set on the company (`PUT /api/v1/org-units/:companyId/thresholds`), a team (`PUT /api/v1/org-units/:teamId/thresholds`) and a project (`PUT /api/v1/projects/:id/thresholds`). Lower levels may tighten; they may loosen only where the level above marks the threshold `overridable`. A layer that would loosen is rejected with `400 threshold_violation`. Until an admin saves a company layer, `RECOMMENDED_COMPANY_THRESHOLDS` applies: signatures, SBOMs and an approved base everywhere; provenance and a CI build from stage up; no fixable criticals anywhere and no criticals in prod; no failing tests; semantic version tags warned in dev and test and required from stage up. A company layer saved before a key existed does not gain it: add it to the layer.

`GET /api/v1/projects/:id/thresholds` returns the layers, the effective values with the level that set each one, and any violations.

## Versioning

Images are registered and promoted by digest, so what runs never changes under
a moving tag. On top of that, `quality.semver_tag` asks that the tag an image is
registered with (`registry/app:1.4.2@sha256:...`) is a
[semantic version](https://semver.org/): `1.4.2`, `v1.4.2` or
`2.0.0-rc.1`. `latest`, `main`, branch names and commit hashes are not.

| Value | Meaning |
| --- | --- |
| `0` | off |
| `1` | warn: the check shows as a warning and does not block |
| `2` | required: an image without a semantic version tag cannot be promoted |

The recommended company layer warns in dev and test and requires it from
stage up (`quality.semver_tag@stage` and `@prod` set to `2`, not overridable).
Teams and projects can raise it, for example to require it in dev as well, but
cannot turn it off where the company requires it. Like any threshold key, it is
set per company, team or project and per tier.

## Base image allowlist

`/api/v1/admin/base-images` (read: any signed-in user; write: `base_image.manage`). A rule names a canonical repository (globs allowed within a path segment), tag globs, optional pinned digests, mirror prefixes that serve the same repository, the tiers it admits and an optional expiry. Images declare their base with the OCI annotations `org.opencontainers.image.base.name` and `org.opencontainers.image.base.digest`, or with Dockerfile `LABEL`s of the same names when the manifest has no annotations; an image without either fails the check.

## Waivers

A waiver is a time-boxed exception for one failing check, for one image digest or the whole project, in named tiers.

- Request: `POST /api/v1/projects/:id/waivers` (`project.deploy`), with a reason and an expiry at most 30 days out.
- Decide: `POST .../waivers/:waiverId/approve`, `/reject` or `/revoke` (`waiver.manage`). The requester can never approve their own waiver.
- A missing signature can never be waived for prod.

Every request, decision and promotion attempt is in the append-only audit log.

## Permissions

| Action | Who |
| --- | --- |
| Register, re-verify, promote to dev, test, stage; request waivers | `project.deploy` (developer, project maintainer) |
| Promote to prod | `promotion.approve` (project maintainer, approver) |
| Approve, reject, revoke waivers | `waiver.manage` (approver, security admin) |
| Set thresholds | `threshold.manage` (org unit admin, project maintainer, security admin) |
| Manage the base image allowlist | `base_image.manage` (security admin) |

Platform admins can do all of these.
