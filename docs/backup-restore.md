# Back up and restore Launchpad

Launchpad keeps all of its state in one Postgres database: projects, environments, role bindings, audit log, deployment runs, policies, costs and tokens. Lose it and the portal starts empty. Hosted apps keep running, because Fleet and the clusters hold what is deployed, but nobody can promote, roll back or see history until the database is back.

This page covers the database. Two more things need a copy kept somewhere safe:

- **The secret key** (`secrets.secretKey`, env `LAUNCHPAD_SECRET_KEY`). It seals sessions, agent tokens, SCIM tokens and stored credentials. A restored database is useless without the key it was written with: tokens fail to open and people sign in again, and sealed credentials must be entered again. Keep the key in your password manager or secret store, not only in the cluster.
- **Your values file** and the Secrets it names (database URL, OIDC client secret, GitHub App key, channel secrets).

The GitOps repository is its own backup: it lives in Git.

## Nightly dumps from the chart

Turn on the backup job in your values:

```yaml
backup:
  enabled: true
  schedule: "15 2 * * *"   # cron, in backup.timeZone (empty: the cluster's)
  retentionDays: 14         # dumps older than this are pruned from the volume
  persistence:
    size: 20Gi
  s3:
    bucket: launchpad-backups
    endpoint: https://minio.example.internal
    prefix: launchpad/
    secretName: launchpad-backup-s3   # keys accessKey and secretKey
```

```bash
kubectl -n launchpad create secret generic launchpad-backup-s3 \
  --from-literal=accessKey=... --from-literal=secretKey=...
```

Each run:

1. `pg_dump --format=custom` writes `launchpad-<UTC time>.dump` to the backup volume (a PersistentVolumeClaim the chart keeps on uninstall, or `persistence.existingClaim`).
2. `pg_restore --list` reads the dump back. A dump it cannot read fails the job, so a broken file never counts as a backup.
3. Dumps older than `retentionDays` are deleted from the volume.
4. With `s3.bucket` set, the dump is copied to the bucket with the AWS CLI, which works with MinIO, AWS S3 and other S3-compatible stores. Use a bucket lifecycle rule to expire old copies there, and object lock or versioning if you want copies that an attacker with cluster access cannot delete.

The job runs with the database URL from `secrets.database`, as the image's unprivileged `postgres` user (`backup.runAsUser`, 70 in the Alpine image). `backup.image` must be the same Postgres major version as your server or newer. With a private CA (`trustedCA`), the upload trusts it too.

Keep a copy off the cluster. A dump on a volume in the same cluster does not survive losing the cluster, so set `s3` to a bucket outside it, or copy the volume elsewhere.

If `networkPolicy.egress` is set, the job needs egress to the database and to the S3 endpoint, the same as the API needs the database.

Run a backup now, for example before an upgrade:

```bash
kubectl -n launchpad create job --from=cronjob/launchpad-db-backup launchpad-db-backup-manual
kubectl -n launchpad logs -f job/launchpad-db-backup-manual --all-containers
```

### Recovery point and time

- **Recovery point**: up to a day with the default schedule. Run the job more often (`schedule: "15 */4 * * *"`) to lose less. For minutes, use continuous archiving below.
- **Recovery time**: a restore of a few hundred MB takes minutes. The portal and MCP server are down while it runs; hosted apps are not affected.

### Continuous archiving instead

If Launchpad's database runs on CloudNativePG, its Barman Cloud plugin archives WAL to object storage and restores to any point in time. On a managed database (RDS, Azure Database for PostgreSQL, Cloud SQL) use the provider's point-in-time restore. The chart's dumps still help there as a portable copy that does not depend on the provider.

## Restore

Restore into the same Launchpad version that made the dump, or a newer one. A newer version runs its migrations on start, since migrations only add (see [upgrading.md](upgrading.md)). Never restore a dump from a newer version into an older one.

1. Get the dump: from the bucket (`aws s3 cp s3://launchpad-backups/launchpad/<name> .`) or the volume.
2. Make sure the secret key in the cluster is the one in use when the dump was taken.
3. Run the restore script from a checkout of this repository:

   ```bash
   NAMESPACE=launchpad RELEASE=launchpad deploy/helm/restore-launchpad-db.sh launchpad-20261212T021500Z.dump
   ```

   It asks you to type `restore`, then:

   - scales the API, MCP server and gate worker to zero so nothing writes during the restore (the web front end stays up and shows the API as unavailable);
   - reads the database URL from the release's database Secret (or `DATABASE_URL`), and passes it to a short-lived pod through a temporary Secret;
   - checks the dump with `pg_restore --list`, then runs `pg_restore --clean --if-exists --no-owner --single-transaction`, so a failed restore leaves the database as it was;
   - scales everything back to its previous replica count and deletes the temporary pod and Secret, even if the restore fails.

4. Sign in and check the audit log's newest entries match the time of the dump.

Things to know after a restore:

- Work done after the dump is gone from Launchpad: projects, deploy history, approvals, role bindings. What was deployed is still in Git and on the clusters; the next deploy of each environment brings Launchpad's records back in line.
- Agent tokens and SCIM tokens issued after the dump no longer work. Issue new ones.
- Your IdP pushes SCIM changes again on its next sync cycle.

## Disaster recovery drill

Practice the restore before you need it, at least once a quarter:

1. Install Launchpad into a scratch namespace with a new, empty database and the production secret key.
2. Restore last night's dump into it with `NAMESPACE=<scratch>`.
3. Sign in, open a few projects, and check the audit log.
4. Record how long it took. That is your recovery time.
5. Uninstall the scratch release and delete its database.
