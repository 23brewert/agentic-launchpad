# @launchpad/verifier

Collects gate evidence (`ImageEvidence` from `@launchpad/core`) for one image pinned by digest. The gate engine in `@launchpad/core` turns that evidence into pass or fail per environment; this package only gathers facts.

It drives standard open source tools through argument arrays (never a shell), so it works for any language or build system:

| Fact | Tool | Source |
| --- | --- | --- |
| Signature | `cosign verify` | Keyless (Fulcio identity + OIDC issuer) or key based, per the trust policy |
| Provenance | `cosign verify-attestation --type slsaprovenance1` (then `slsaprovenance02`) | SLSA provenance from GitHub Actions, GitLab CI, Bitbucket Pipelines, Harness or any builder |
| SBOM | `cosign verify-attestation --type cyclonedx` / `spdxjson`, else `syft scan` | Attested SBOM preferred; generated one marked `source: generated` |
| Vulnerabilities | `trivy sbom` (default) or `grype sbom:` | Scans the SBOM, so the image is pulled once; findings keep OSV, GHSA and vendor aliases |
| Base image | `crane manifest` | OCI annotations `org.opencontainers.image.base.name` and `.base.digest`, else the same keys as image config labels |
| Metrics, policy | `cosign verify-attestation --type <predicate URI>` | The two Launchpad predicates below |
| Image config | `crane config` | User, ports, labels, entrypoint and env variable names (values are dropped) |
| Platform policies | `kyverno apply <dirs> --json subject.json` | Org `ValidatingPolicy` files in `policies.dirs`, see `docs/gates.md` |

Tool failures never throw. They come back as `verified: false` with the tool's error, or as a missing `vulnerabilities` block, and in `warnings`. The gate engine then fails the matching checks. References must be pinned by digest; every tool is handed `registry/repo@sha256:...`, never a tag.

## Configuration

```json
{
  "trust": [
    {
      "kind": "keyless",
      "identityRegexp": "^https://github\\.com/acme/.+/\\.github/workflows/.+@refs/heads/main$",
      "issuer": "https://token.actions.githubusercontent.com"
    },
    { "kind": "keyless", "identityRegexp": "^https://gitlab\\.example\\.com/acme/", "issuer": "https://gitlab.example.com" },
    { "kind": "key", "key": "k8s://launchpad/cosign-public-key" }
  ],
  "ciBuilders": ["^https://github\\.com/actions/runner", "^https://ci\\.example\\.internal/"],
  "scanner": "trivy",
  "policies": { "dirs": ["/etc/launchpad/policies/gates"] },
  "env": { "TRIVY_DB_REPOSITORY": "registry.example.internal/mirror/trivy-db" }
}
```

`ciBuilders` are regexes matched against the SLSA builder id. A match marks the build `origin: "ci"`; any other verified builder is `local` (a developer machine). The defaults cover GitHub Actions, the SLSA GitHub generator, GitLab runners, Bitbucket Pipelines and Harness. Add your self-hosted CI URLs.

## CLI

```sh
launchpad-verify ghcr.io/acme/payments@sha256:<digest> --config verifier.json
```

Prints `{ "evidence": ..., "warnings": [...] }`. Exit code 0 means evidence was collected, not that the image passed.

## Launchpad attestations

CI can attest numbers and policy results that the gates compare with thresholds. Both are in-toto statements whose subject is the image digest, signed with the same identity as the image:

```sh
cosign attest --yes --type https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1 --predicate metrics.json "$IMAGE@$DIGEST"
```

### Metrics: `https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1`

```json
{
  "metrics": {
    "quality.coverage_pct": 84.2,
    "quality.tests_failed": 0,
    "reliability.startup_seconds": 3.5
  }
}
```

Keys must start with `quality.`, `reliability.` or `security.` and use lowercase letters, digits, `_` and `.`. Values must be finite numbers. Anything else is ignored. A threshold with the same key (for example `quality.coverage_pct`, set at company, team or project level) is compared with the value; a threshold with no matching metric fails.

### Policy: `https://github.com/23brewert/agentic-launchpad/attestations/policy/v1`

```json
{
  "results": [
    { "id": "no-root", "category": "security", "passed": false, "message": "container runs as uid 0" },
    { "id": "probes-defined", "category": "reliability", "passed": true }
  ]
}
```

`category` is `quality`, `security` (default) or `reliability`. Each result becomes a gate check named `policy:<id>`. If a rule appears more than once, a failure wins.

## Image

The gate worker image (`apps/api/worker.Dockerfile`) contains this package, its `launchpad-verify` CLI and pinned versions of cosign v3.1.6, syft v1.57.2, grype v0.122.1, trivy v0.77.0 and crane v0.22.1. The tools are compiled with `go install`, which verifies every module against the Go checksum database.
