#!/usr/bin/env bash
# Deploys rendered manifests into a kind cluster and checks that they work:
# the app becomes ready, PostgreSQL comes up through CloudNativePG, the
# network policy blocks other namespaces, and every catalog and Fleet object
# the renderer writes is accepted by the real CRDs.
#
# Needs: kubectl, helm, docker, a current kube context, and a built
# packages/deploy (pnpm turbo run build --filter=@launchpad/deploy).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
render="node $here/../dist/cli.js"
work="$(mktemp -d)"

CNPG_VERSION="${CNPG_VERSION:-1.30.2}"
FLEET_VERSION="${FLEET_VERSION:-0.17.0}"

step() { echo; echo "==> $*"; }

step "Installing CloudNativePG $CNPG_VERSION"
kubectl apply --server-side -f \
  "https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-${CNPG_VERSION%.*}/releases/cnpg-${CNPG_VERSION}.yaml"
kubectl -n cnpg-system rollout status deployment/cnpg-controller-manager --timeout=180s

step "Installing the Redis and MinIO operators and the Fleet CRDs"
helm repo add ot-helm https://ot-container-kit.github.io/helm-charts/ >/dev/null
helm repo add minio-operator https://operator.min.io >/dev/null
helm repo update >/dev/null
helm upgrade --install redis-operator ot-helm/redis-operator -n redis-operator --create-namespace --wait --timeout 5m
helm upgrade --install minio-operator minio-operator/operator -n minio-operator --create-namespace --wait --timeout 5m
helm upgrade --install fleet-crd \
  "https://github.com/rancher/fleet/releases/download/v${FLEET_VERSION}/fleet-crd-${FLEET_VERSION}.tgz" \
  -n cattle-fleet-system --create-namespace --wait

step "Resolving the test image digest"
docker pull -q docker.io/nginxinc/nginx-unprivileged:stable-alpine >/dev/null
image="$(docker inspect --format '{{index .RepoDigests 0}}' docker.io/nginxinc/nginx-unprivileged:stable-alpine)"
echo "web image: $image"

step "Rendering and applying the e2e app"
$render --spec "$here/launchpad.yaml" --tier dev --image "web=$image" > "$work/e2e.yaml"
kubectl apply --server-side -f "$work/e2e.yaml"

step "Waiting for PostgreSQL and the web service"
kubectl -n e2e-dev wait cluster.postgresql.cnpg.io/db --for=condition=Ready --timeout=600s
kubectl -n e2e-dev rollout status deployment/web --timeout=300s
kubectl -n e2e-dev get secret db-app >/dev/null
kubectl -n e2e-dev exec deploy/web -- sh -c 'test -n "$DB_URL"'

probe() {
  # A pod that passes the restricted Pod Security Standard and fetches a URL.
  local ns="$1" name="$2" url="$3"
  kubectl -n "$ns" run "$name" --rm -i --restart=Never --quiet --image=docker.io/curlimages/curl:latest \
    --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":100,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"'"$name"'","image":"docker.io/curlimages/curl:latest","args":["-sS","-o","/dev/null","-m","5","-w","%{http_code}","'"$url"'"],"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}' \
    2>/dev/null
}

step "Checking network policy: same namespace allowed"
code="$(probe e2e-dev probe-inside http://web.e2e-dev.svc.cluster.local/ || true)"
echo "inside: ${code}"
[[ "$code" == *200 ]] || { echo "expected 200 from inside the namespace"; exit 1; }

step "Checking network policy: other namespaces denied"
kubectl create namespace e2e-outsider --dry-run=client -o yaml | kubectl apply -f -
code="$(probe e2e-outsider probe-outside http://web.e2e-dev.svc.cluster.local/ || true)"
echo "outside: ${code:-no response}"
[[ "$code" != *200 ]] || { echo "expected the default-deny policy to block another namespace"; exit 1; }

step "Checking the full example against the real CRDs (stage tier, replicated catalog)"
digest="sha256:$(printf 'a%.0s' {1..64})"
$render --spec "$here/../examples/shop.launchpad.yaml" --tier stage \
  --image "web=ghcr.io/example/shop-web@$digest" --image "api=ghcr.io/example/shop-api@$digest" \
  --catalog-image redis=quay.io/opstree/redis:latest \
  --catalog-image redis-sentinel=quay.io/opstree/redis-sentinel:latest \
  > "$work/shop.yaml"
# The namespace must exist before namespaced objects can be dry-run.
kubectl create namespace shop-stage --dry-run=client -o yaml | kubectl apply -f -
kubectl apply --server-side --dry-run=server -f "$work/shop.yaml"

step "Checking the Fleet GitRepo against the Fleet CRD"
$render --spec "$here/launchpad.yaml" --tier dev --image "web=$image" \
  --fleet-out "$work/fleet" --cluster local --repo https://git.example.com/platform/deployments.git >/dev/null
kubectl create namespace fleet-default --dry-run=client -o yaml | kubectl apply -f -
kubectl apply --server-side --dry-run=server -f "$work/fleet/fleet/gitrepos/e2e-dev.yaml"

echo
echo "e2e passed"
