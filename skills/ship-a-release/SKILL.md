---
name: ship-a-release
description: Take a compliant app from built image to running environment through Launchpad's gates, one environment at a time
---
# Ship a release through the gates

Use this once `check_compliance` with the projectId reports `compliant: true` (which includes renovate.json matching the upgrade policy) and the project exists. Launchpad never builds images: the developer's machine or the org's CI builds, signs and pushes them. Launchpad verifies, promotes and deploys.

## 1. Build, sign and push (outside Launchpad)

The gates check what the image proves about itself. Make sure the build produces:

- **A signature**: `cosign sign <image>@<digest>` with the org's trusted identity (keyless in CI, or the org key).
- **SLSA provenance**: from CI (GitHub Actions `actions/attest-build-provenance`, GitLab, Bitbucket, Harness). Builds from a laptop are fine for dev, but stage and prod usually require a CI build.
- **An SBOM**: CycloneDX or SPDX, attested with `cosign attest --type cyclonedx`. Without one the worker generates it, which is slower.
- **The base image annotation**: the `org.opencontainers.image.base.name` label from the Dockerfile.
- Optionally, **quality and reliability metrics** (test results, coverage) attested by CI, if the org's thresholds need them.

If the user has no CI pipeline yet, offer to write one for their CI system that does all of the above. Use their CI system; do not switch systems.

Every build gets a version tag: a semantic version such as `1.4.2`, `1.5.0-rc.1`, or for a build from a branch, a prerelease such as `1.5.0-main.42` (CI run number) or `1.5.0-dev.20261209.3`. `register_image` refuses an image without one, and the `quality.semver_tag` gate requires it in every environment. The same image may also carry `latest` or `main`, but Launchpad never registers, deploys or promotes by those. Never reuse a version for a different build: bump it. Push, then get the digest: `docker buildx imagetools inspect <image:version>` or the CI output.

## 2. Register the image

`register_image` with the project id and the reference with both version tag and digest, `registry/repo:1.4.2@sha256:...`. Promotion moves that exact version and digest from environment to environment, so what you tested in dev is what reaches prod. Verification for dev starts right away. Registering the same digest again is harmless.

## 3. Read the gate

`get_gate_status` for `dev`. If it returns `no_evidence`, verification is still running: wait a little and ask again, or check `get_image`.

- `verdict: pass`: go on.
- `verdict: fail`: read `blocking`. Fix the cause in the code, Dockerfile or pipeline, then build a new image. Common fixes:
  - signature or provenance not verified: sign with the trusted identity, attest provenance in CI.
  - vulnerabilities: update the base image digest or the vulnerable dependency.
  - `security.known_compromised`: the image contains a package version known to be malicious (an OSV `MAL-` advisory). Do not try to waive it. Remove or replace that version (Renovate's fix PR does this when one exists), rotate any secrets the build or app could reach, tell the user, and build a new image. When the org's upgrade policy only warns, the check shows `warn` and does not block, but still tell the user.
  - base image not allowed: switch to a base from `get_policy`.
  - `policy:kyverno/...`: the org's own rule; the message says what it checks.
- Only when a fix is impossible right now, tell the user a waiver exists. Waivers are requested and approved by people, by someone other than the requester, and never cover signatures in prod.

## 4. Promote, one environment at a time

`promote` to `dev`, then later `test`, `stage`, `prod`. The order is enforced.

- `201`: admitted.
- `202 evaluating`: evidence was stale and is being re-verified. Wait and call `promote` again.
- `409 gate_failed`: the failing checks are listed. Do not retry the same image; fix and rebuild.
- `409 out_of_order`: promote to the tier named in the message first.
- Promoting to prod needs the promotion approver role. Always confirm with the user before stage and prod.

## 5. Deploy

Call `get_budget_status` first. If `overBudget` is true, or `atRisk` is true and the change adds replicas, resources or a new environment, tell the user which budget (project, team, department, company or cost center) is affected and let them decide before deploying.

Then call `check_placement` with the tier and the full launchpad.yaml. If the result is `refuse`, the deploy will be refused too: follow the `check-capacity-before-deploy` skill.

`deploy` with the tier and the full launchpad.yaml. Each service runs the newest image admitted to that tier, pinned by digest. Launchpad commits the manifests to the GitOps repository and Fleet applies them.

- `not_placed`: an admin must place the environment on a cluster first.
- `images_not_admitted`: promote an image for the listed services to this tier.
- `gitops_not_configured`: the platform has no GitOps repository yet; tell an admin.
- `inputs_required`: launchpad.yaml declares `inputs` (plain settings such as a partner account id) that a person has not set for this tier. Show the user the names and descriptions from `get_environment_inputs` and the portal link in the message. You cannot set them. Deploy again once they say they are filled in.
- An answer with `approval` instead of `commit`: the agent policy holds deploys to this tier for a person. Give the user the link, then check `get_approval`. When it is `executed`, the deploy ran; `rejected` comes with the reviewer's reason. Never send the same deploy again while it is pending.
- `secretsWaiting` in a successful answer: the cluster could not read those secrets from the store at its last report. Ask the user to put the values in their secret manager at the key shown by `list_secret_stores`. The environment shows "Waiting for secret values" until they sync.
- `agents_paused` or `human_only`: stop and tell the user. An admin paused agents, or only a person can take this step.
- `rate_limited`: wait as told. Do not retry in a loop.

## 6. Confirm it is running

`get_environments` shows the cluster, what is running, health and URLs reported by the cluster agent. Report the URL and health to the user. If it is unhealthy, check the health check path and port in launchpad.yaml against what the app serves.

## 7. Keep it upgraded

Upgrade PRs come from Renovate, following the project's upgrade policy. Patch-level security fixes merge on their own once required checks pass (unless the policy says otherwise); minor and major upgrades wait for a person. When you change dependencies yourself, do not bypass the release-age hold by pinning versions that are only hours old. If `check_compliance` reports `deps.renovate_policy`, the policy changed: fetch `get_renovate_config` again and update renovate.json.
