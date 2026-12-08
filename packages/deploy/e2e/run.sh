#!/usr/bin/env bash
# Deploys rendered manifests into a kind cluster and checks that they work:
# the app becomes ready, PostgreSQL comes up through CloudNativePG, the
# network policy blocks other namespaces, and every catalog and Fleet object
# the renderer writes is accepted by the real CRDs.
#
# Needs: kubectl, docker, jq, curl, a current kube context, and a built
# packages/deploy (pnpm turbo run build --filter=@launchpad/deploy).
# Set CLUSTER_AGENT to a built cluster-agent binary to also check the agent.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
render="node $here/../dist/cli.js"
work="$(mktemp -d)"

CNPG_VERSION="${CNPG_VERSION:-1.30.2}"
FLEET_VERSION="${FLEET_VERSION:-0.17.0}"
REDIS_OPERATOR_VERSION="${REDIS_OPERATOR_VERSION:-v0.28.0}"
MINIO_OPERATOR_VERSION="${MINIO_OPERATOR_VERSION:-v7.1.1}"
CURL_IMAGE="${CURL_IMAGE:-docker.io/curlimages/curl:8.23.0}"

step() { echo; echo "==> $*"; }

step "Installing CloudNativePG $CNPG_VERSION"
kubectl apply --server-side -f \
  "https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-${CNPG_VERSION%.*}/releases/cnpg-${CNPG_VERSION}.yaml"
kubectl -n cnpg-system rollout status deployment/cnpg-controller-manager --timeout=180s

step "Installing the Redis, MinIO and Fleet CRDs"
# Only the resource definitions: the test validates our Redis, MinIO and Fleet
# objects against them with a server-side dry run, so their operators and
# images are not needed.
kubectl apply --server-side \
  -f "https://raw.githubusercontent.com/OT-CONTAINER-KIT/redis-operator/${REDIS_OPERATOR_VERSION}/config/crd/bases/redis.redis.opstreelabs.in_redis.yaml" \
  -f "https://raw.githubusercontent.com/OT-CONTAINER-KIT/redis-operator/${REDIS_OPERATOR_VERSION}/config/crd/bases/redis.redis.opstreelabs.in_redisreplications.yaml" \
  -f "https://raw.githubusercontent.com/minio/operator/${MINIO_OPERATOR_VERSION}/resources/base/crds/minio.min.io_tenants.yaml"
curl -sSfL "https://github.com/rancher/fleet/releases/download/v${FLEET_VERSION}/fleet-crd-${FLEET_VERSION}.tgz" | tar xz -C "$work"
kubectl apply --server-side -f "$work/fleet-crd/templates/crds.yaml"
kubectl wait --for=condition=Established --timeout=60s \
  crd/redis.redis.redis.opstreelabs.in crd/redisreplications.redis.redis.opstreelabs.in \
  crd/tenants.minio.min.io crd/gitrepos.fleet.cattle.io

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
  # It runs to completion and we read its log afterwards: attaching with
  # `kubectl run -i` can miss the output of a container that exits quickly.
  local ns="$1" name="$2" url="$3"
  kubectl -n "$ns" run "$name" --restart=Never --image="$CURL_IMAGE" \
    --overrides='{"spec":{"securityContext":{"runAsNonRoot":true,"runAsUser":100,"seccompProfile":{"type":"RuntimeDefault"}},"containers":[{"name":"'"$name"'","image":"'"$CURL_IMAGE"'","args":["-sS","-o","/dev/null","-m","5","-w","%{http_code}","'"$url"'"],"securityContext":{"allowPrivilegeEscalation":false,"capabilities":{"drop":["ALL"]}}}]}}' \
    >/dev/null
  local phase=""
  for _ in $(seq 1 60); do
    phase="$(kubectl -n "$ns" get "pod/$name" -o jsonpath='{.status.phase}' 2>/dev/null || true)"
    [[ "$phase" == Succeeded || "$phase" == Failed ]] && break
    sleep 1
  done
  kubectl -n "$ns" logs "pod/$name" 2>/dev/null || true
  kubectl -n "$ns" delete pod "$name" --wait=false >/dev/null 2>&1 || true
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

if [[ -n "${CLUSTER_AGENT:-}" ]]; then
  step "Running the cluster agent once with its least-privilege service account"
  repo_root="$here/../../.."
  kubectl apply -f "$repo_root/deploy/cluster-agent/rbac.yaml"
  # Ask the agent for a secret the same way a rendered environment does.
  kubectl -n e2e-dev create configmap launchpad-generated-secrets \
    --from-literal=secrets.json='[{"name":"e2e-generated","keys":["password"]}]' \
    --dry-run=client -o yaml | kubectl label --local -f - launchpad/generated-secrets=true -o yaml | kubectl apply -f -
  token="$(kubectl -n launchpad-system create token cluster-agent --duration=10m)"
  server="$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')"
  kubectl config view --minify --raw -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d > "$work/ca.crt"
  cat > "$work/agent.kubeconfig" <<KUBE
apiVersion: v1
kind: Config
clusters: [{name: e2e, cluster: {server: "$server", certificate-authority: "$work/ca.crt"}}]
users: [{name: agent, user: {token: "$token"}}]
contexts: [{name: agent, context: {cluster: e2e, user: agent}}]
current-context: agent
KUBE
  KUBECONFIG="$work/agent.kubeconfig" LAUNCHPAD_CLUSTER_NAME=e2e "$CLUSTER_AGENT" --once --print > "$work/report.json"
  cat "$work/report.json"
  kubectl -n e2e-dev get secret e2e-generated -o jsonpath='{.data.password}' | base64 -d | grep -Eq '^[A-Za-z0-9_-]{40,}$'
  phase="$(jq -r '.environments[] | select(.namespace=="e2e-dev") | .phase' "$work/report.json")"
  db="$(jq -r '.environments[] | select(.namespace=="e2e-dev") | .dependencies[] | select(.name=="db") | .ready' "$work/report.json")"
  url="$(jq -r '.environments[] | select(.namespace=="e2e-dev") | .urls.web' "$work/report.json")"
  [[ "$url" == "http://web-e2e-dev.apps.example.internal/" ]] || { echo "unexpected web url: $url"; exit 1; }
  [[ "$phase" == ready && "$db" == true ]] || { echo "expected e2e-dev ready with db ready, got phase=$phase db=$db"; exit 1; }
  # The agent must not be able to read secrets.
  if KUBECONFIG="$work/agent.kubeconfig" kubectl -n e2e-dev get secret db-app >/dev/null 2>&1; then
    echo "the cluster agent can read secrets; its role is too broad"; exit 1
  fi
fi

echo
echo "e2e passed"
