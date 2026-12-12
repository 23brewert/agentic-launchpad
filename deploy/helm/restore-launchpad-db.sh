#!/usr/bin/env bash
# Restores Launchpad's database from a dump made by the chart's backup job
# (backup.enabled) or by pg_dump --format=custom.
#
#   deploy/helm/restore-launchpad-db.sh launchpad-20261212T021500Z.dump
#
# Environment (defaults in brackets):
#   RELEASE       Helm release name [launchpad]
#   NAMESPACE     namespace [launchpad]
#   DATABASE_URL  target database. Read from the release's database Secret
#                 when unset (DB_SECRET, DB_SECRET_KEY [launchpad-database, uri]).
#   PG_IMAGE      image with pg_restore [docker.io/library/postgres:18-alpine]
#   YES           set to 1 to skip the confirmation prompt
#
# What it does: scales the API, MCP server and gate worker to zero so nothing
# writes during the restore, runs pg_restore --clean --if-exists in a
# short-lived pod, then scales everything back to its previous replica count.
# The dump replaces every Launchpad table. See docs/backup-restore.md.
set -euo pipefail

DUMP="${1:?usage: $0 <dump file>}"
RELEASE="${RELEASE:-launchpad}"
NAMESPACE="${NAMESPACE:-launchpad}"
PG_IMAGE="${PG_IMAGE:-docker.io/library/postgres:18-alpine}"
[ -f "$DUMP" ] || { echo "no such file: $DUMP" >&2; exit 1; }

if [ -z "${DATABASE_URL:-}" ]; then
  secret="${DB_SECRET:-launchpad-database}"
  key="${DB_SECRET_KEY:-uri}"
  DATABASE_URL="$(kubectl -n "$NAMESPACE" get secret "$secret" -o "jsonpath={.data.$key}" | base64 -d)"
fi
[ -n "$DATABASE_URL" ] || { echo "DATABASE_URL is empty" >&2; exit 1; }

host="$(printf '%s' "$DATABASE_URL" | sed -E 's#^[a-z]+://([^@]*@)?([^/:?]+).*#\2#')"
echo "Restore $DUMP into the database on $host (release $RELEASE, namespace $NAMESPACE)."
echo "Every Launchpad table is replaced. Changes made after the dump are lost."
if [ "${YES:-0}" != "1" ]; then
  read -r -p "Type restore to continue: " answer
  [ "$answer" = "restore" ] || { echo "stopped"; exit 1; }
fi

declare -A replicas
deployments="$(kubectl -n "$NAMESPACE" get deploy -l "app.kubernetes.io/instance=$RELEASE" \
  -o jsonpath='{range .items[*]}{.metadata.name}={.spec.replicas}{"\n"}{end}' | grep -v -- '-web=' || true)"
restore_scale() {
  for d in "${!replicas[@]}"; do
    kubectl -n "$NAMESPACE" scale deploy "$d" --replicas="${replicas[$d]}" >/dev/null
  done
  kubectl -n "$NAMESPACE" delete pod launchpad-restore --ignore-not-found >/dev/null 2>&1 || true
  kubectl -n "$NAMESPACE" delete secret launchpad-restore --ignore-not-found >/dev/null 2>&1 || true
}
trap restore_scale EXIT
while IFS='=' read -r name count; do
  [ -n "$name" ] || continue
  replicas[$name]="$count"
  kubectl -n "$NAMESPACE" scale deploy "$name" --replicas=0 >/dev/null
  echo "scaled $name to 0 (was $count)"
done <<< "$deployments"
kubectl -n "$NAMESPACE" wait --for=delete pod -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/component!=web,app.kubernetes.io/component!=db-backup" --timeout=180s >/dev/null 2>&1 || true

# The URL holds a password: pass it through a short-lived Secret, not the pod spec.
kubectl -n "$NAMESPACE" create secret generic launchpad-restore --from-literal=DATABASE_URL="$DATABASE_URL" >/dev/null
kubectl -n "$NAMESPACE" run launchpad-restore --image="$PG_IMAGE" --restart=Never --overrides='{
  "spec": {"containers": [{"name": "launchpad-restore", "image": "'"$PG_IMAGE"'",
    "command": ["sleep", "3600"],
    "envFrom": [{"secretRef": {"name": "launchpad-restore"}}]}]}}' >/dev/null
kubectl -n "$NAMESPACE" wait --for=condition=Ready pod/launchpad-restore --timeout=180s >/dev/null
kubectl -n "$NAMESPACE" cp "$DUMP" launchpad-restore:/tmp/launchpad.dump
kubectl -n "$NAMESPACE" exec launchpad-restore -- sh -ec '
  pg_restore --list /tmp/launchpad.dump > /dev/null
  pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error \
    --dbname="$DATABASE_URL" /tmp/launchpad.dump
'
echo "restored. Scaling Launchpad back up; the API runs any newer migrations on start."
