# Upgrade policy for hosted apps

Hosted apps take dependency and base image upgrades through [Renovate](https://docs.renovatebot.com), under one upgrade policy that org admins manage. Launchpad turns the policy into three things that are enforced, not just written down:

1. A **renovate.json** for each project repository, rendered from the project's effective policy.
2. A **compliance rule** that compares the repository's renovate.json with the rendered one (policy drift).
3. A **promotion gate check**, `security.known_compromised`, that blocks or warns about images containing known malicious package versions.

Everything here uses free tools: Renovate for upgrade PRs, and OSV data (through the gate worker's Trivy or Grype scan and Renovate's `osvVulnerabilityAlerts`) for advisories.

## The policy

| Field | What it controls | Stricter means |
| --- | --- | --- |
| Release-age hold (`releaseAgeDays`) | Days a new version must be public before Renovate offers it. Hijacked releases are usually found and pulled within days. | More days |
| Security fixes skip the hold (`securitySkipsReleaseAge`) | Whether vulnerability fix PRs open right away or wait like other upgrades. | No order: change only where allowed |
| Auto-merge level (`autoMerge`) | `off`, `security_patches`, `all_patches` or `patches_and_minors`. Majors always wait for review. | Closer to `off` |
| Required checks (`requiredChecks`) | CI, promotion gates and image scan must pass before an auto-merge. | More checks |
| Compromised response (`compromisedResponse`) | `fix_pr`: open a fix PR, gates only warn. `fix_pr_and_out_of_policy`: also block promotions and mark running deployments out of policy. | `fix_pr_and_out_of_policy` |
| Grace period (`graceDays`) | Days a running deployment may stay out of policy before it is blocked. | Fewer days |
| Schedule (`schedule`) | Days and hours, in a time zone, when routine upgrade PRs may open. Security fixes ignore it. | No order: change only where allowed |
| Grouping (`grouping`) | One PR per dependency, per ecosystem, or one for all non-major upgrades. | No order: change only where allowed |

The built-in default holds new versions for 3 days, lets security fixes skip the hold, auto-merges patch-level security fixes once CI, gates and the image scan pass, blocks promotions of compromised images with a 7 day grace period for running deployments, and opens routine PRs Monday to Thursday, 06:00 to 18:00 UTC, one PR per ecosystem.

## Company, team and project levels

The policy follows the same model as [gate thresholds](gates.md#thresholds):

- The **company** sets a full policy under Admin, Upgrade policy (`PUT /api/v1/admin/upgrade-policy`, `org.manage` on the company). It also lists the fields lower levels may loosen or change (`overridable`). By default that is the schedule and grouping, which affect when PRs open, not what is trusted.
- A **team** or **project** sets only the fields it wants to override (`PUT /api/v1/org-units/:teamId/upgrade-policy`, `PUT /api/v1/projects/:id/upgrade-policy`, `threshold.manage`). It may always make a field stricter. It may loosen a field, or change a field with no stricter direction, only where the level above marks it overridable.
- A team can pass the right to loosen a field on to its projects, but only for fields it was allowed to loosen itself.
- A layer that would loosen a locked field is refused with `400 upgrade_policy_violation`. If the company later tightens its policy, older team or project values that are now looser are ignored (the stricter value applies) and reported in `violations`.
- Overrides that would combine into auto-merge without CI turn auto-merge off.

In the portal, Admin, Upgrade policy has a "Policy for" picker: the company, a team or a project. Each lower level shows every field with the inherited value, where it comes from, whether it may be loosened, and a live preview of the effective policy. Each project page has an Upgrade policy panel with the effective values, the checks branch protection must require, and the rendered renovate.json.

Every change is in the audit log: `setting.update` for the company (resource `setting/upgrade_policy`) and `upgrade_policy.set` or `upgrade_policy.reset` for a team (`org_unit/<id>`) or project (`project/<id>`).

| Request | Returns |
| --- | --- |
| `GET /api/v1/admin/upgrade-policy` | The company policy and its `overridable` fields. Any signed-in user. |
| `GET /api/v1/org-units/:id/upgrade-policy` | The company policy, the team's layer and the team's effective policy. |
| `GET /api/v1/projects/:id/upgrade-policy` | The effective policy, which level set each field, the layers and any violations. `project.read`. |
| `GET /api/v1/projects/:id/renovate-config` | The rendered renovate.json (`content`, `config`), the `path` to write it to, and the `requiredStatusChecks`. `project.read`. |

## The rendered renovate.json

`renderRenovateConfig` in `@launchpad/core` is a pure function: the same policy always produces the same file. Option names were checked against Renovate's configuration options and its option definitions in December 2026.

| Policy | Renovate options |
| --- | --- |
| Base | `extends: ["config:best-practices"]` (digest pinning, GitHub Action pins, abandoned package notes), `dependencyDashboard: true`, `labels: ["dependencies"]`, `internalChecksFilter: "strict"` |
| Release-age hold | Top-level `minimumReleaseAge` and a package rule with the same hold for major, minor, patch and digest updates. The rule matters: presets such as `security:minimumReleaseAgeNpm` set their own 3 day hold in a package rule, which would otherwise win over a longer top-level value. |
| Security fixes skip the hold | `vulnerabilityAlerts.minimumReleaseAge: null`, or the hold when they may not skip it. Renovate applies `vulnerabilityAlerts` over package rules. |
| Vulnerability alerts | `osvVulnerabilityAlerts: true` (OSV.dev, direct dependencies) and `vulnerabilityAlerts` (GitHub advisories) with labels `dependencies` and `security`, `vulnerabilityFixStrategy: "lowest"` |
| Auto-merge | `automerge: false` by default. `security_patches` adds a rule matching `isVulnerabilityAlert = true` and patch updates, with `automerge: true` and `groupName: null` so a fix is never bundled with routine updates. `all_patches` and `patches_and_minors` add a rule for routine patch (and minor) updates. The last rule always sets `automerge: false` for majors. |
| Required checks | `automergeType: "pr"`, `platformAutomerge: true`, `ignoreTests: false`. Renovate has no option that names required checks: with platform auto-merge, the Git host merges only once the branch protection's required status checks pass. The required checks are listed in the file's `description` and in `requiredStatusChecks`; turn them on in branch protection. |
| Schedule | `timezone` and a cron `schedule` such as `* 6-17 * * 1,2,3,4` (Renovate needs `*` for minutes). Vulnerability fixes always ignore the schedule. |
| Grouping | Package rules with `groupName` for minor and patch updates, per ecosystem (`{{manager}} non-major updates`) or for all. At the `all_patches` level patches and minors go in separate groups, so patch groups can merge on their own. |

Teams may add their own package rules (for example `allowedVersions`, reviewers, labels or extra grouping) as long as those rules do not set auto-merge or release-age options.

## Policy drift

`POST /api/v1/compliance/check` and the `check_compliance` MCP tool take an optional `projectId`. With it, the check also reads the repository's Renovate config from the submitted files and compares it with the rendered one:

| Rule | Severity | Finding |
| --- | --- | --- |
| `deps.renovate_present` | error | No Renovate config among the files (renovate.json, .github/renovate.json, .renovaterc and the other names Renovate reads). A warning when there is more than one. |
| `deps.renovate_policy` | error | The file is not plain JSON (JSON5 cannot be checked; use renovate.json); a policy field differs (`extends`, `timezone`, `schedule`, `minimumReleaseAge`, `internalChecksFilter`, `automerge`, `automergeType`, `platformAutomerge`, `ignoreTests`, `osvVulnerabilityAlerts`, `vulnerabilityAlerts`); a rendered package rule is missing, changed or out of order; an added rule sets auto-merge or release-age options; Renovate is turned off; or a weakening top-level option such as `minimumReleaseAgeBehaviour` or `ignorePresets` is set. |
| `deps.renovate_policy` | warning | An added rule sets `enabled: false`, which also stops security fixes for those packages. |

A missing and a `null` option count as the same, because Renovate treats them alike. When the policy changes, every repository's file drifts until an agent fetches `get_renovate_config` again; the finding says so.

The skills require this: `launchpad-workflow` writes renovate.json from `get_renovate_config` and checks with the project id, `onboard-existing-app` replaces existing Renovate or Dependabot setups, and `ship-a-release` starts only once the check passes. CI can call the same endpoint with the repository's files to fail a pull request that changes the policy fields.

## Compromised versions at the gate

When the API or the gate worker evaluates a gate, it reads the project's effective upgrade policy and adds the check `security.known_compromised`. It counts SBOM components whose scan finding has an OSV `MAL-` id, as the id or as an alias. Those are entries from the [OpenSSF malicious packages](https://github.com/ossf/malicious-packages) feed that OSV.dev publishes: versions published by an attacker, which no fixed version makes safe to keep.

| Compromised response | Malicious package found | Scan did not run |
| --- | --- | --- |
| `fix_pr_and_out_of_policy` | `fail`: blocks admission to dev and every promotion | `fail` |
| `fix_pr` | `warn`: shown with the checks, does not block | `warn` |

A failing check can be waived like any other, by an approver other than the requester. The check needs no network access of its own: it reads the findings the worker's scanner already stored. The check only sees what the scanner reports: whether a `MAL-` id or alias appears depends on the scanner's vulnerability database, so pair the gate with Renovate's `osvVulnerabilityAlerts` and an OSV-Scanner pull request check, which read OSV directly.

The grace period applies to deployments that are already running. Marking them out of policy and blocking them after the grace period belongs to runtime monitoring and is not enforced yet; promotions are blocked right away.

## What is not enforced yet

- Required status checks are listed but not configured on the Git host; Launchpad does not manage branch protection.
- The drift check runs when an agent or CI calls it with the repository's files. Launchpad does not read repositories on its own.
- JSON5 Renovate configs and the `renovate` key in package.json are not read; use renovate.json.
