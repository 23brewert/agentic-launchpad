# Auto-teardown

Environments nobody uses cost money and widen the attack surface. Auto-teardown
hibernates them, after a warning, and keeps their data so they can come back as
they were.

## What hibernating does

The sweep commits a hibernated version of the environment's last deployed
GitOps files (`projects/<project>/<tier>/manifests.yaml`); Fleet applies it.

| Object | Hibernated |
| --- | --- |
| Deployments | Scaled to 0 replicas |
| Ingresses | Removed, so nothing is exposed |
| PostgreSQL (CloudNativePG `Cluster`) | Annotated `cnpg.io/hibernation: "on"`: pods stop, volumes stay |
| Redis, MinIO tenants, secrets, volumes, namespace, network policies | Kept as they are |

Every hibernated object carries the annotation `launchpad/hibernated: "true"`.
Nothing is deleted. Waking (portal, `wake_environment` MCP tool or
`POST /api/v1/projects/:id/environments/:tier/wake`), deploying again, or
renewing a project whose renewal lapsed commits the original files back.

## When an environment is hibernated

Two rules, set by platform admins under **Admin > Auto-teardown**
(`GET`/`PUT /api/v1/admin/lifecycle-policy`):

- **Idle.** No inbound traffic and no deploy for N days, per tier. Defaults:
  dev and test 14 days, stage 30 days, prod off. Traffic comes from the cluster
  agent (Hubble, Traefik or ingress-nginx metrics, see [runtime.md](runtime.md)).
  An environment whose agent does not report traffic, or whose last report is
  more than a day old, is never treated as idle.
- **Renewal.** Off by default. When on, a project maintainer (or an org unit or
  platform admin; action `project.renew`) confirms every N days that the project
  is still needed: the **Confirm still in use** button on the project page, the
  `renew_project` MCP tool, or `POST /api/v1/projects/:id/renew`. When it
  lapses, the chosen tiers (default dev, test and stage) are hibernated.

## Warnings first, always

The sweep runs every `LAUNCHPAD_LIFECYCLE_SWEEP_MINUTES` (default 60; 0 turns it
off), on one API replica at a time.

1. When an environment is due within `warnDays` (default 7), it is marked
   *Hibernates soon* with a fixed date, the warning is written to the audit log
   (`environment.teardown_warning`), shown on the project page and in
   `get_lifecycle`, and posted to `LAUNCHPAD_NOTIFY_WEBHOOK_URL` when set.
2. An environment that was never warned is never hibernated, even if it is
   already overdue (for example when the policy was just switched on): it gets a
   full warning period first.
3. If traffic returns or someone deploys before the date, the warning clears.
4. On the date, it is hibernated (`environment.hibernate` in the audit log, with
   the GitOps commit).

## Not yet covered

- Deleting the data of long-hibernated environments. Data is kept until an
  admin removes the environment.
- Per-project exemptions. Use the per-tier settings, or keep renewal off.
- Redis and object storage keep running while hibernated; only PostgreSQL has a
  declarative hibernation mode.
