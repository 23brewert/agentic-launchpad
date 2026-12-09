#!/usr/bin/env bash
# Upgrades a Launchpad install to a version, from this checkout's chart.
#
#   deploy/helm/update-launchpad.sh                # newest build from main
#   deploy/helm/update-launchpad.sh 0.1.0-main.42  # a specific main build
#   deploy/helm/update-launchpad.sh 0.2.0          # a release
#
# Environment (defaults in brackets):
#   VALUES     values file(s), space separated [homelab-values.yaml]
#   RELEASE    Helm release name [launchpad]
#   NAMESPACE  namespace [launchpad]
#   IMAGES     image repository prefix [ghcr.io/23brewert/agentic-launchpad]
#   PULL       set to 0 to skip "git pull --ff-only" [1]
#
# The version is checked against the registry for every Launchpad image
# before Helm runs, so a missing tag fails here instead of as ImagePullBackOff.
# Back up the database first (docs/upgrading.md).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
VALUES="${VALUES:-homelab-values.yaml}"
RELEASE="${RELEASE:-launchpad}"
NAMESPACE="${NAMESPACE:-launchpad}"
IMAGES="${IMAGES:-ghcr.io/23brewert/agentic-launchpad}"
COMPONENTS=(api gate-worker mcp-server web cluster-agent)

registry="${IMAGES%%/*}"
path="${IMAGES#*/}"

tags() {
  # Anonymous pull token; works for public ghcr.io packages.
  local token
  token="$(curl -fsS "https://$registry/token?scope=repository:$path/$1:pull" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p')"
  curl -fsS -H "Authorization: Bearer $token" "https://$registry/v2/$path/$1/tags/list?n=10000" |
    tr ',' '\n' | sed -n 's/.*"\([^"]*\)".*/\1/p'
}

if [ "${PULL:-1}" != 0 ]; then
  git -C "$ROOT" pull --ff-only
fi

VERSION="${1:-}"
if [ -z "$VERSION" ]; then
  VERSION="$(tags api | grep -E '^[0-9]+\.[0-9]+\.[0-9]+-main\.[0-9]+$' | sort -V | tail -1)"
  [ -n "$VERSION" ] || { echo "No main build found under $IMAGES/api; pass a version." >&2; exit 1; }
  echo "Newest main build: $VERSION"
fi
VERSION="${VERSION#v}"

for c in "${COMPONENTS[@]}"; do
  if ! tags "$c" | grep -qx "$VERSION"; then
    echo "$IMAGES/$c has no tag $VERSION. Pick a version that every image has (the Images workflow summary lists them)." >&2
    exit 1
  fi
done

args=()
for f in $VALUES; do args+=(-f "$f"); done

helm upgrade "$RELEASE" "$ROOT/deploy/helm/launchpad" -n "$NAMESPACE" "${args[@]}" --set "image.tag=$VERSION"
kubectl -n "$NAMESPACE" rollout status "deployment/$RELEASE-api" --timeout=5m
echo "Launchpad is at $VERSION. Upgrade cluster agents next (Admin > Clusters shows which are behind)."
