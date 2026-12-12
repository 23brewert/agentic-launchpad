/* eslint-disable @typescript-eslint/no-explicit-any -- tests read deep into untyped Kubernetes objects */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import type { K8sObject, RenderContext } from "./context.js";
import { ingressClassProblem, missingApis, operatorStatus } from "./operators.js";
import { renderFleet } from "./fleet.js";
import { CA_BUNDLE_CONFIGMAP, GENERATED_SECRETS_CONFIGMAP, renderEnvironment, toYaml } from "./render.js";
import { parseSpec, type LaunchpadSpec } from "./spec.js";

const DIGEST = "sha256:" + "a".repeat(64);
const parsed = parseSpec(readFileSync(new URL("../examples/shop.launchpad.yaml", import.meta.url), "utf8"));
if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
const spec: LaunchpadSpec = parsed.spec;

function ctx(overrides: Partial<RenderContext> = {}): RenderContext {
  return {
    project: "shop",
    tier: "dev",
    team: "Payments Team",
    costCenter: "CC-1042",
    images: { web: `ghcr.io/example/shop-web@${DIGEST}`, api: `ghcr.io/example/shop-api@${DIGEST}` },
    baseDomain: "apps.example.internal",
    catalogImages: {
      redis: { default: "registry.example.com/redis:8" },
      "redis-sentinel": { default: "registry.example.com/redis-sentinel:8" },
    },
    ...overrides,
  };
}

function find(objects: K8sObject[], kind: string, name?: string): any[] {
  return objects.filter((o) => o.kind === kind && (name === undefined || o.metadata.name === name));
}

describe("renderEnvironment", () => {
  it("mounts the private CA bundle only for services that opt in", () => {
    const trusting: LaunchpadSpec = {
      ...spec,
      services: spec.services.map((svc, i) => ({ ...svc, trustCA: i === 0 })),
    };
    const { objects } = renderEnvironment(trusting, ctx());
    const [first, second] = trusting.services.map((svc) => find(objects, "Deployment", svc.name)[0]!.spec.template.spec);
    const volume = first.volumes.find((v: any) => v.name === "trusted-ca");
    expect(volume.configMap).toEqual({ name: CA_BUNDLE_CONFIGMAP, items: [{ key: "ca.crt", path: "ca.crt" }], optional: true });
    const container = first.containers[0];
    expect(container.volumeMounts).toContainEqual({ name: "trusted-ca", mountPath: "/etc/launchpad/ca", readOnly: true });
    expect(container.env).toContainEqual({ name: "NODE_EXTRA_CA_CERTS", value: "/etc/launchpad/ca/ca.crt" });
    expect(container.env).toContainEqual({ name: "SSL_CERT_DIR", value: "/etc/ssl/certs:/etc/launchpad/ca" });
    expect(second.volumes.some((v: any) => v.name === "trusted-ca")).toBe(false);
    expect((second.containers[0].env ?? []).some((e: any) => e.name === "NODE_EXTRA_CA_CERTS")).toBe(false);
  });

  it("puts everything in one namespace per project environment with restricted pod security", () => {
    const { namespace, objects } = renderEnvironment(spec, ctx());
    expect(namespace).toBe("shop-dev");
    const ns = find(objects, "Namespace")[0]!;
    expect(ns.metadata.labels?.["pod-security.kubernetes.io/enforce"]).toBe("restricted");
    expect(ns.metadata.labels?.["launchpad/team"]).toBe("Payments-Team");
    for (const o of objects.filter((o) => o.kind !== "Namespace")) {
      expect(o.metadata.namespace, `${o.kind}/${o.metadata.name}`).toBe("shop-dev");
      expect(o.metadata.labels?.["launchpad/cost-center"]).toBe("CC-1042");
    }
  });

  it("lets in the cluster's ingress controller and monitoring namespaces", () => {
    const nsOf = (policy: any) => policy.spec.ingress[0].from.map((f: any) => f.namespaceSelector.matchLabels["kubernetes.io/metadata.name"]);
    const plain = renderEnvironment(spec, ctx()).objects;
    expect(nsOf(find(plain, "NetworkPolicy", "allow-ingress-controller")[0])).toEqual(["kube-system"]);
    expect(find(plain, "NetworkPolicy", "allow-monitoring")).toEqual([]);

    const { objects } = renderEnvironment(spec, ctx({ ingressControllerNamespaces: ["traefik", "ingress-nginx"], monitoringNamespaces: ["cattle-monitoring-system"] }));
    const ingress = find(objects, "NetworkPolicy", "allow-ingress-controller")[0];
    expect(nsOf(ingress)).toEqual(["traefik", "ingress-nginx"]);
    expect(ingress.spec.ingress[0].ports.length).toBeGreaterThan(0);
    const monitoring = find(objects, "NetworkPolicy", "allow-monitoring")[0];
    expect(monitoring.spec.podSelector).toEqual({});
    expect(nsOf(monitoring)).toEqual(["cattle-monitoring-system"]);
  });

  it("denies all traffic by default and opens only what is needed", () => {
    const { objects } = renderEnvironment(spec, ctx());
    const names = find(objects, "NetworkPolicy").map((o) => o.metadata.name);
    expect(names).toEqual([
      "default-deny",
      "allow-same-namespace",
      "allow-dns",
      "allow-ingress-controller",
      "allow-catalog-operators",
      "allow-kube-api-postgres",
      "allow-kube-api-bucket",
      "allow-declared-egress",
    ]);
    const deny = find(objects, "NetworkPolicy", "default-deny")[0]!;
    expect(deny.spec).toEqual({ podSelector: {}, policyTypes: ["Ingress", "Egress"] });
    const operators = find(objects, "NetworkPolicy", "allow-catalog-operators")[0]! as any;
    expect(operators.spec.ingress[0].from.map((f: any) => f.namespaceSelector.matchLabels["kubernetes.io/metadata.name"]))
      .toEqual(["cnpg-system", "redis-operator", "minio-operator"]);
  });

  it("sets a quota and container defaults", () => {
    const { objects } = renderEnvironment(spec, ctx({ tier: "prod" }));
    const quota = find(objects, "ResourceQuota")[0]! as any;
    expect(quota.spec.hard["limits.cpu"]).toBe("16");
    expect(quota.spec.hard["services.loadbalancers"]).toBe("0");
    expect(find(objects, "LimitRange")).toHaveLength(1);
  });

  it("runs services hardened and pinned by digest", () => {
    const { objects } = renderEnvironment(spec, ctx());
    const dep = find(objects, "Deployment", "api")[0]! as any;
    const pod = dep.spec.template.spec;
    const c = pod.containers[0];
    expect(c.image).toBe(`ghcr.io/example/shop-api@${DIGEST}`);
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(c.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false });
    expect(c.readinessProbe.httpGet).toEqual({ path: "/ready", port: 9000 });
    expect(c.livenessProbe.httpGet).toEqual({ path: "/ready", port: 9000 });
    expect(c.env.map((e: any) => e.name)).toEqual([
      "ORDERS_DB_URL",
      "API_CACHE_HOST",
      "API_CACHE_PORT",
      "API_CACHE_PASSWORD",
      "UPLOADS_ENDPOINT",
      "UPLOADS_BUCKET",
      "UPLOADS_ACCESS_KEY_ID",
      "UPLOADS_SECRET_ACCESS_KEY",
      "LAUNCHPAD_WEB_URL",
      "LAUNCHPAD_WEB_PUBLIC_URL",
      "LAUNCHPAD_API_URL",
    ]);
    expect(c.env[0].valueFrom.secretKeyRef).toEqual({ name: "orders-db-app", key: "uri" });
  });

  it("refuses an image that is not pinned by digest", () => {
    expect(() => renderEnvironment(spec, ctx({ images: { web: "ghcr.io/example/shop-web:latest" } }))).toThrow(
      /pinned by digest/,
    );
  });

  it("refuses a spec deployed under another project's name", () => {
    expect(() => renderEnvironment(spec, ctx({ project: "other" }))).toThrow(/names the app "shop"/);
  });

  it("runs single catalog pods in dev and replicated sets in prod", () => {
    const dev = renderEnvironment(spec, ctx()).objects as any[];
    const prod = renderEnvironment(spec, ctx({ tier: "prod" })).objects as any[];

    expect(find(dev, "Cluster", "orders-db")[0].spec.instances).toBe(1);
    expect(find(dev, "Cluster", "orders-db")[0].spec.storage.size).toBe("2Gi");
    expect(find(prod, "Cluster", "orders-db")[0].spec.instances).toBe(3);
    expect(find(prod, "Cluster", "orders-db")[0].spec.storage.size).toBe("50Gi");

    expect(find(dev, "Redis", "api-cache")).toHaveLength(1);
    expect(find(prod, "Redis")).toHaveLength(0);
    const repl = find(prod, "RedisReplication", "api-cache")[0];
    expect(repl.spec.clusterSize).toBe(3);
    expect(repl.spec.sentinel.size).toBe(3);

    expect(find(dev, "Tenant", "objects")[0].spec.pools[0]).toMatchObject({ servers: 1, volumesPerServer: 1 });
    expect(find(prod, "Tenant", "objects")[0].spec.pools[0]).toMatchObject({ servers: 3, volumesPerServer: 2 });

    const api = find(prod, "Deployment", "api")[0];
    const host = api.spec.template.spec.containers[0].env.find((e: any) => e.name === "API_CACHE_HOST");
    expect(host.value).toBe("api-cache-master");
    expect(api.spec.replicas).toBe(3);
    expect(find(prod, "PodDisruptionBudget", "api")).toHaveLength(1);
  });

  it("lets admins change catalog replica defaults", () => {
    const { objects } = renderEnvironment(spec, ctx({ tier: "stage", catalogReplicas: { stage: 2 } }));
    expect((find(objects, "Cluster")[0] as any).spec.instances).toBe(2);
  });

  it("renders Redis pods that the restricted Pod Security Standard admits", () => {
    const restricted = { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] }, runAsNonRoot: true };
    const dev = renderEnvironment(spec, ctx()).objects;
    const redis = find(dev, "Redis", "api-cache")[0] as any;
    expect(redis.spec.securityContext).toMatchObject(restricted);
    expect(redis.spec.podSecurityContext).toMatchObject({ runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } });
    const prod = renderEnvironment(spec, ctx({ tier: "prod" })).objects;
    const repl = find(prod, "RedisReplication", "api-cache")[0] as any;
    expect(repl.spec.securityContext).toMatchObject(restricted);
    expect(repl.spec.sentinel.securityContext).toMatchObject(restricted);
    expect(repl.spec.sentinel.podSecurityContext).toMatchObject({ runAsNonRoot: true });
  });

  it("needs an allowed image for Redis", () => {
    expect(() => renderEnvironment(spec, ctx({ catalogImages: {} }))).toThrow(/no redis image is set/);
  });

  it("lists secrets for the cluster agent to generate and never writes Secret objects", () => {
    const { objects, generatedSecrets } = renderEnvironment(spec, ctx());
    expect(find(objects, "Secret")).toHaveLength(0);
    expect(generatedSecrets.map((s) => s.name)).toEqual(["api-cache-redis-auth", "objects-config", "objects-user"]);
    const cm = find(objects, "ConfigMap", GENERATED_SECRETS_CONFIGMAP)[0]! as any;
    expect(JSON.parse(cm.data["secrets.json"])).toEqual(generatedSecrets);
  });

  it("builds ingress hosts from project and tier, without the tier in prod", () => {
    const dev = renderEnvironment(spec, ctx({ tlsClusterIssuer: "letsencrypt" }));
    expect(dev.urls).toEqual({ web: "https://web-shop-dev.apps.example.internal/" });
    const prod = renderEnvironment(spec, ctx({ tier: "prod" }));
    expect(prod.urls).toEqual({ web: "http://web-shop.apps.example.internal/" });
  });

  it("asks cert-manager for a certificate and redirects plain HTTP per ingress controller", () => {
    const legacy = renderEnvironment(spec, ctx({ tlsClusterIssuer: "corp-ca" }));
    const legacyIngress = find(legacy.objects, "Ingress", "web")[0]! as any;
    expect(legacyIngress.metadata.annotations).toEqual({ "cert-manager.io/cluster-issuer": "corp-ca" });
    expect(legacyIngress.spec.tls).toEqual([{ hosts: ["web-shop-dev.apps.example.internal"], secretName: "web-tls" }]);
    expect(find(legacy.objects, "Middleware")).toHaveLength(0);

    const traefik = renderEnvironment(spec, ctx({ ingressClassName: "traefik", tlsClusterIssuer: "ignored", tls: { issuer: "vault-issuer", redirect: true } }));
    const ingress = find(traefik.objects, "Ingress", "web")[0]! as any;
    expect(ingress.metadata.annotations).toEqual({
      "cert-manager.io/cluster-issuer": "vault-issuer",
      "traefik.ingress.kubernetes.io/router.middlewares": "shop-dev-launchpad-https-redirect@kubernetescrd",
    });
    const middleware = find(traefik.objects, "Middleware", "launchpad-https-redirect")[0]! as any;
    expect(middleware.metadata.namespace).toBe("shop-dev");
    expect(middleware.spec).toEqual({ redirectScheme: { scheme: "https", permanent: true } });
    expect(traefik.urls.web).toMatch(/^https:/);

    const nginx = renderEnvironment(spec, ctx({ ingressClassName: "nginx", tls: { issuer: "team-ca", issuerKind: "Issuer", redirect: true } }));
    expect((find(nginx.objects, "Ingress", "web")[0]! as any).metadata.annotations).toEqual({
      "cert-manager.io/issuer": "team-ca",
      "nginx.ingress.kubernetes.io/force-ssl-redirect": "true",
    });
    expect(find(nginx.objects, "Middleware")).toHaveLength(0);

    const other = renderEnvironment(spec, ctx({ ingressClassName: "haproxy", tls: { issuer: "corp-ca", redirect: true } }));
    expect(Object.keys((find(other.objects, "Ingress", "web")[0]! as any).metadata.annotations)).toEqual(["cert-manager.io/cluster-issuer"]);
  });

  it("probes liveness on its own path when one is set", () => {
    const own = parseSpec(
      "apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\nservices:\n  - name: api\n    image: ghcr.io/example/shop-api\n    port: 9000\n    healthCheck: { path: /ready, livenessPath: /livez }\n",
    );
    if (!own.ok) throw new Error(JSON.stringify(own.issues));
    const c = (find(renderEnvironment(own.spec, ctx()).objects, "Deployment", "api")[0]! as any).spec.template.spec.containers[0];
    expect(c.readinessProbe.httpGet.path).toBe("/ready");
    expect(c.startupProbe.httpGet.path).toBe("/ready");
    expect(c.livenessProbe.httpGet).toEqual({ path: "/livez", port: 9000 });
  });

  it("is deterministic and serializes to valid YAML", () => {
    const a = toYaml(renderEnvironment(spec, ctx()).objects);
    const b = toYaml(renderEnvironment(spec, ctx()).objects);
    expect(a).toBe(b);
    const docs = a.split(/^---$/m).map((d) => parse(d));
    expect(docs.every((d) => d.apiVersion && d.kind && d.metadata.name)).toBe(true);
  });

  it("quotes YAML 1.1 booleans so Kubernetes keeps them as strings", () => {
    const out = toYaml(renderEnvironment(spec, ctx({ tier: "prod" })).objects);
    expect(out).toContain('resolveHostnames: "yes"');
  });
});

describe("renderFleet", () => {
  it("writes a bundle and a GitRepo pinned to one cluster", () => {
    const c = ctx({ tier: "test" });
    const fleet = renderFleet(renderEnvironment(spec, c), c, {
      clusterName: "rke2-dev",
      repo: "https://git.example.com/platform/deployments.git",
    });
    expect(Object.keys(fleet.files).sort()).toEqual([
      "fleet/gitrepos/shop-test.yaml",
      "projects/shop/test/fleet.yaml",
      "projects/shop/test/manifests.yaml",
    ]);
    const fleetYaml = parse(fleet.files["projects/shop/test/fleet.yaml"]!);
    expect(fleetYaml.defaultNamespace).toBe("shop-test");
    const gitRepo = parse(fleet.files["fleet/gitrepos/shop-test.yaml"]!);
    expect(gitRepo).toMatchObject({
      kind: "GitRepo",
      metadata: { name: "shop-test", namespace: "fleet-default" },
      spec: { paths: ["projects/shop/test"], targets: [{ clusterName: "rke2-dev" }], correctDrift: { enabled: true } },
    });
  });
});

describe("multi-service apps", () => {
  const full = parseSpec(readFileSync(new URL("../examples/fullstack.launchpad.yaml", import.meta.url), "utf8"));
  if (!full.ok) throw new Error(JSON.stringify(full.issues));
  const spec = full.spec;
  const digests = { web: "ghcr.io/example/todo-web@sha256:" + "a".repeat(64), api: "ghcr.io/example/todo-api@sha256:" + "b".repeat(64), worker: "ghcr.io/example/todo-worker@sha256:" + "c".repeat(64) };
  const out = renderEnvironment(spec, ctx({ project: "todo", images: digests, tlsClusterIssuer: "letsencrypt" }));
  const find = (kind: string, name: string) => out.objects.find((o: any) => o.kind === kind && o.metadata.name === name) as any;

  it("routes both services on one host by path", () => {
    expect(find("Ingress", "web").spec.rules[0].host).toBe("app-todo-dev.apps.example.internal");
    expect(find("Ingress", "api").spec.rules[0]).toMatchObject({ host: "app-todo-dev.apps.example.internal", http: { paths: [{ path: "/api" }] } });
  });

  it("gives every service the in-cluster and public URLs", () => {
    const env = Object.fromEntries(find("Deployment", "web").spec.template.spec.containers[0].env.map((e: any) => [e.name, e.value]));
    expect(env).toMatchObject({
      LAUNCHPAD_WEB_URL: "http://web",
      LAUNCHPAD_WEB_PUBLIC_URL: "https://app-todo-dev.apps.example.internal",
      LAUNCHPAD_API_URL: "http://api",
      LAUNCHPAD_API_PUBLIC_URL: "https://app-todo-dev.apps.example.internal/api",
    });
    expect(env).not.toHaveProperty("LAUNCHPAD_WORKER_URL");
  });

  it("runs a worker without a Service, ingress or probes", () => {
    expect(find("Service", "worker")).toBeUndefined();
    expect(find("Ingress", "worker")).toBeUndefined();
    const c = find("Deployment", "worker").spec.template.spec.containers[0];
    expect(c.ports).toBeUndefined();
    expect(c.readinessProbe).toBeUndefined();
    expect(c.env.map((e: any) => e.name)).toContain("TODO_DB_URL");
  });
});

describe("operator check", () => {
  it("names the operators a deploy needs that the cluster lacks", () => {
    const objects = [
      { apiVersion: "apps/v1", kind: "Deployment" },
      { apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster" },
      { apiVersion: "redis.redis.opstreelabs.in/v1beta2", kind: "Redis" },
      { apiVersion: "example.com/v1", kind: "Widget" },
    ];
    expect(missingApis(objects, undefined)).toBeUndefined();
    const missing = missingApis(objects, ["v1", "apps/v1", "postgresql.cnpg.io/v1"])!;
    expect(missing.map((m) => m.apiVersion)).toEqual(["redis.redis.opstreelabs.in/v1beta2", "example.com/v1"]);
    expect(missing[0]!.operator?.install).toContain("ot-helm/redis-operator");
    expect(missing[1]!.operator).toBeUndefined();
    expect(operatorStatus(["postgresql.cnpg.io/v1"])!.find((o) => o.name === "CloudNativePG")!.installed).toBe(true);
    expect(operatorStatus(["traefik.io/v1alpha1"])!.some((o) => o.name === "Traefik CRDs")).toBe(false);
  });

  it("refuses an ingress class the cluster does not have", () => {
    const ingress = [{ kind: "Ingress" }];
    const classes = [{ name: "nginx", controller: "k8s.io/ingress-nginx", default: true }];
    expect(ingressClassProblem("traefik", undefined, ingress)).toBeUndefined();
    expect(ingressClassProblem("traefik", classes, [{ kind: "Deployment" }])).toBeUndefined();
    expect(ingressClassProblem("traefik", classes, ingress)).toBe('the cluster has no IngressClass "traefik"; it has nginx (k8s.io/ingress-nginx, default)');
    expect(ingressClassProblem("nginx", classes, ingress)).toBeUndefined();
    expect(ingressClassProblem(null, classes, ingress)).toBeUndefined();
    expect(ingressClassProblem(null, [{ name: "nginx", controller: "k8s.io/ingress-nginx" }], ingress)).toMatch(/none of its IngressClasses is the default/);
  });
});

describe("per-service network rules", () => {
  const YAML = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    ingress: { path: / }
  - name: api
    image: ghcr.io/example/shop-api
    port: 9000
    network:
      from: [web]
      egress:
        - { cidr: 198.51.100.0/24, ports: [5432] }
        - { host: api.payments.example.com, ports: [443] }
  - name: worker
    image: ghcr.io/example/shop-worker
    network: { from: [] }
egress:
  - { host: "*.s3.example.com", ports: [443] }
`;
  const ctxFor = () => ({ project: "shop", tier: "dev" as const, images: { web: "ghcr.io/example/shop-web@sha256:" + "a".repeat(64), api: "ghcr.io/example/shop-api@sha256:" + "b".repeat(64), worker: "ghcr.io/example/shop-worker@sha256:" + "c".repeat(64) }, baseDomain: "apps.example.com" });

  it("lets only the listed services in, and gives each service its own egress", () => {
    const parsed = parseSpec(YAML);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const { objects } = renderEnvironment(parsed.spec, ctxFor());
    const byName = (name: string) => objects.find((o) => o.metadata.name === name) as any;
    expect(byName("allow-same-namespace").spec.podSelector).toEqual({ matchExpressions: [{ key: "launchpad/service", operator: "NotIn", values: ["api", "worker"] }] });
    expect(byName("allow-to-api").spec.ingress).toEqual([{ from: [{ podSelector: { matchExpressions: [{ key: "launchpad/service", operator: "In", values: ["web"] }] } }] }]);
    expect(byName("allow-to-worker").spec.ingress).toEqual([]);
    expect(byName("allow-egress-api").spec.egress).toEqual([{ to: [{ ipBlock: { cidr: "198.51.100.0/24" } }], ports: [{ protocol: "TCP", port: 5432 }] }]);
    expect(byName("allow-declared-egress")).toBeUndefined();
    const hosts = byName("allow-hosts-api");
    expect(hosts.kind).toBe("CiliumNetworkPolicy");
    expect(hosts.spec.egress[1]).toEqual({ toFQDNs: [{ matchName: "api.payments.example.com" }], toPorts: [{ ports: [{ port: "443", protocol: "TCP" }] }] });
    expect(byName("allow-declared-hosts").spec.egress[1].toFQDNs).toEqual([{ matchPattern: "*.s3.example.com" }]);
  });

  it("rejects unknown services and rules with both or neither of cidr and host", () => {
    const bad = parseSpec(YAML.replace("from: [web]", "from: [web, mailer]").replace("- { cidr: 198.51.100.0/24, ports: [5432] }", "- { cidr: 198.51.100.0/24, host: db.example.com, ports: [5432] }"));
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    const messages = bad.issues.map((i) => i.message).join(" | ");
    expect(messages).toMatch(/"mailer" is not a service/);
    expect(messages).toMatch(/either cidr or host/);
  });
});

describe("workload shapes", () => {
  const D = (c: string) => "sha256:" + c.repeat(64);
  const YAML = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 9000
    uses: [orders-db]
    ingress: { path: /api, stripPath: true }
    ports:
      - { name: grpc, port: 9090 }
      - { name: syslog, port: 5514, protocol: UDP, public: true, sourceRanges: [203.0.113.0/24] }
    sidecars:
      - { name: proxy, image: ghcr.io/example/proxy, args: [--port, "15000"] }
    initContainers:
      - { name: migrate, image: ghcr.io/example/shop-api, args: [migrate] }
jobs:
  - name: nightly
    image: ghcr.io/example/shop-jobs
    schedule: "15 2 * * *"
    timeZone: Europe/Berlin
    uses: [orders-db]
    suspend: { dev: true }
    egress: [{ cidr: 198.51.100.0/24, ports: [443] }]
dependencies:
  - name: orders-db
    kind: postgres
    shareWith: [billing]
`;
  const images = {
    api: `ghcr.io/example/shop-api@${D("a")}`,
    "api/proxy": `ghcr.io/example/proxy@${D("b")}`,
    "api/migrate": `ghcr.io/example/shop-api@${D("a")}`,
    nightly: `ghcr.io/example/shop-jobs@${D("c")}`,
  };
  const base = { project: "shop", tier: "dev" as const, images, baseDomain: "apps.example.com", ingressClassName: "traefik", loadBalancers: true };
  const parsedSpec = () => {
    const p = parseSpec(YAML);
    if (!p.ok) throw new Error(JSON.stringify(p.issues));
    return p.spec;
  };

  it("runs sidecars as native sidecars before init containers, with the service's connections", () => {
    const { objects } = renderEnvironment(parsedSpec(), base);
    const pod = find(objects, "Deployment", "api")[0].spec.template.spec;
    expect(pod.initContainers.map((c: any) => [c.name, c.restartPolicy])).toEqual([["proxy", "Always"], ["migrate", undefined]]);
    expect(pod.initContainers[1].image).toBe(images["api/migrate"]);
    expect(pod.initContainers[1].env.map((e: any) => e.name)).toContain("ORDERS_DB_URL");
    expect(pod.initContainers[0].securityContext.readOnlyRootFilesystem).toBe(true);
  });

  it("adds extra ports, and a LoadBalancer only for public ones", () => {
    const { objects } = renderEnvironment(parsedSpec(), base);
    expect(find(objects, "Service", "api")[0].spec.ports.map((p: any) => `${p.name}/${p.protocol}/${p.port}`)).toEqual(["http/TCP/80", "grpc/TCP/9090", "syslog/UDP/5514"]);
    const lb = find(objects, "Service", "api-public")[0];
    expect(lb.spec.type).toBe("LoadBalancer");
    expect(lb.spec.ports).toEqual([{ name: "syslog", port: 5514, targetPort: "syslog", protocol: "UDP" }]);
    expect(lb.spec.loadBalancerSourceRanges).toEqual(["203.0.113.0/24"]);
    expect(find(objects, "ResourceQuota")[0].spec.hard["services.loadbalancers"]).toBe("1");
    expect(find(objects, "NetworkPolicy", "allow-public-api")[0].spec.ingress[0]).toEqual({ from: [{ ipBlock: { cidr: "203.0.113.0/24" } }], ports: [{ protocol: "UDP", port: 5514 }] });
  });

  it("refuses public ports on clusters without load balancers", () => {
    expect(() => renderEnvironment(parsedSpec(), { ...base, loadBalancers: false })).toThrow(/does not allow load balancers/);
  });

  it("strips the path with a Traefik middleware, or an nginx rewrite, and refuses other classes", () => {
    const traefik = renderEnvironment(parsedSpec(), base).objects;
    expect(find(traefik, "Middleware", "api-strip-path")[0].spec.stripPrefix.prefixes).toEqual(["/api"]);
    expect(find(traefik, "Ingress", "api")[0].metadata.annotations["traefik.ingress.kubernetes.io/router.middlewares"]).toBe("shop-dev-api-strip-path@kubernetescrd");
    const nginx = renderEnvironment(parsedSpec(), { ...base, ingressClassName: "nginx" }).objects;
    const ing = find(nginx, "Ingress", "api")[0];
    expect(ing.metadata.annotations["nginx.ingress.kubernetes.io/rewrite-target"]).toBe("/$2");
    expect(ing.spec.rules[0].http.paths[0]).toMatchObject({ path: "/api(/|$)(.*)", pathType: "ImplementationSpecific" });
    expect(() => renderEnvironment(parsedSpec(), { ...base, ingressClassName: "haproxy" })).toThrow(/stripPath/);
  });

  it("renders jobs as hardened CronJobs with their own egress", () => {
    const { objects } = renderEnvironment(parsedSpec(), base);
    const cron = find(objects, "CronJob", "nightly")[0];
    expect(cron.spec).toMatchObject({ schedule: "15 2 * * *", timeZone: "Europe/Berlin", concurrencyPolicy: "Forbid", suspend: true });
    const pod = cron.spec.jobTemplate.spec.template.spec;
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.containers[0].image).toBe(images.nightly);
    expect(pod.containers[0].env.map((e: any) => e.name)).toContain("ORDERS_DB_URL");
    expect(find(objects, "NetworkPolicy", "allow-egress-nightly")).toHaveLength(1);
    expect((renderEnvironment(parsedSpec(), { ...base, tier: "prod" }).objects.find((o) => o.kind === "CronJob") as any).spec.suspend).toBe(false);
  });

  it("shares a PostgreSQL: a role and secret per consumer, readable only from its namespace", () => {
    const { objects, generatedSecrets } = renderEnvironment(parsedSpec(), base);
    const cluster = find(objects, "Cluster", "orders-db")[0];
    expect(cluster.spec.managed.roles).toEqual([
      { name: "share_billing", ensure: "present", comment: "Launchpad project billing", login: true, inRoles: ["app"], passwordSecret: { name: "orders-db-share-billing" } },
    ]);
    expect(generatedSecrets.find((s) => s.name === "orders-db-share-billing")).toMatchObject({ type: "kubernetes.io/basic-auth", labels: { "cnpg.io/reload": "true" }, templates: { username: "share_billing" } });
    expect(find(objects, "Role", "read-orders-db-share-billing")[0].rules[0].resourceNames).toEqual(["orders-db-share-billing"]);
    expect(find(objects, "RoleBinding", "read-orders-db-share-billing")[0].subjects[0]).toEqual({ kind: "ServiceAccount", name: "launchpad-shared-reader", namespace: "billing-dev" });
    expect(find(objects, "NetworkPolicy", "allow-share-orders-db-billing")[0].spec.ingress[0].from[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"]).toBe("billing-dev");
  });

  it("connects a consumer to the owner's PostgreSQL through External Secrets", () => {
    const consumer = parseSpec(`
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: billing }
services:
  - { name: web, image: ghcr.io/example/billing, port: 8080, uses: [orders] }
dependencies:
  - { name: orders, kind: postgres, from: { project: shop, dependency: orders-db } }
`);
    if (!consumer.ok) throw new Error(JSON.stringify(consumer.issues));
    const { objects } = renderEnvironment(consumer.spec, { project: "billing", tier: "dev", images: { web: `ghcr.io/example/billing@${D("d")}` }, baseDomain: "apps.example.com" });
    expect(find(objects, "Cluster")).toHaveLength(0);
    const store = find(objects, "SecretStore", "shared-orders")[0];
    expect(store.spec.provider.kubernetes.remoteNamespace).toBe("shop-dev");
    expect(find(objects, "ExternalSecret", "shared-orders")[0].spec.data[0].remoteRef).toEqual({ key: "orders-db-share-billing", property: "uri" });
    const env = find(objects, "Deployment", "web")[0].spec.template.spec.containers[0].env;
    expect(env.find((e: any) => e.name === "ORDERS_URL").valueFrom.secretKeyRef).toEqual({ name: "shared-orders", key: "uri" });
    expect(find(objects, "NetworkPolicy", "allow-shared-orders")[0].spec.egress[0].to[0].namespaceSelector.matchLabels["kubernetes.io/metadata.name"]).toBe("shop-dev");
  });

  it("rejects shapes that cannot work", () => {
    const bad = parseSpec(`
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: billing }
services:
  - name: web
    image: x
    port: 8080
    ingress: { path: /, stripPath: true }
    ports: [{ name: http, port: 8080 }, { name: a, port: 53, protocol: UDP, sourceRanges: [198.51.100.0/24] }]
    sidecars: [{ name: web, image: y }]
dependencies:
  - { name: cache, kind: redis, shareWith: [shop] }
  - { name: orders, kind: postgres, version: "18", from: { project: shop, dependency: orders-db } }
`);
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    const messages = bad.issues.map((i) => i.message).join("\n");
    expect(messages).toMatch(/stripPath needs a path other than \//);
    expect(messages).toMatch(/port name "http" is used twice/);
    expect(messages).toMatch(/sourceRanges needs public: true/);
    expect(messages).toMatch(/container name "web" is used twice/);
    expect(messages).toMatch(/only postgres can be shared/);
    expect(messages).toMatch(/version is set by the project that owns the database/);
  });
});

describe("progressive delivery", () => {
  const D = "sha256:" + "e".repeat(64);
  const yaml = (rollout: string) => `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: web
    image: ghcr.io/example/shop-web
    port: 8080
    replicas: 4
    ingress: { path: / }
    rollout: ${rollout}
`;
  const render = (rollout: string, extra: Partial<RenderContext> = {}) => {
    const p = parseSpec(yaml(rollout));
    if (!p.ok) throw new Error(JSON.stringify(p.issues));
    return renderEnvironment(p.spec, { project: "shop", tier: "prod", images: { web: `ghcr.io/example/shop-web@${D}` }, baseDomain: "apps.example.com", ...extra }).objects;
  };

  it("replaces the Deployment with a canary Rollout, splitting at the ingress on nginx", () => {
    const objects = render("{ strategy: canary, steps: [{ weight: 10 }, { weight: 50, pause: 10m }] }", { ingressClassName: "nginx" });
    expect(find(objects, "Deployment")).toHaveLength(0);
    const rollout = find(objects, "Rollout", "web")[0];
    expect(rollout.spec.replicas).toBe(4);
    expect(rollout.spec.template.spec.containers[0].image).toBe(`ghcr.io/example/shop-web@${D}`);
    expect(rollout.spec.strategy.canary).toEqual({
      steps: [{ setWeight: 10 }, { pause: {} }, { setWeight: 50 }, { pause: { duration: "10m" } }],
      canaryService: "web-canary",
      stableService: "web",
      trafficRouting: { nginx: { stableIngress: "web" } },
    });
    expect(find(objects, "Service", "web-canary")).toHaveLength(1);
  });

  it("splits by pods on other ingress classes, and only in the listed levels", () => {
    const canary = find(render("{ strategy: canary }", { ingressClassName: "traefik" }), "Rollout", "web")[0].spec.strategy.canary;
    expect(canary.trafficRouting).toBeUndefined();
    expect(canary.steps).toHaveLength(4);
    const dev = parseSpec(yaml("{ strategy: canary, tiers: [prod] }"));
    if (!dev.ok) throw new Error("bad spec");
    const objects = renderEnvironment(dev.spec, { project: "shop", tier: "dev", images: { web: `ghcr.io/example/shop-web@${D}` }, baseDomain: "apps.example.com" }).objects;
    expect(find(objects, "Rollout")).toHaveLength(0);
    expect(find(objects, "Deployment", "web")).toHaveLength(1);
  });

  it("runs blue-green with a preview Service and host", () => {
    const objects = render("{ strategy: blueGreen, preview: true, autoPromote: 10m }", { tls: { issuer: "corp", issuerKind: "ClusterIssuer", redirect: false } });
    expect(find(objects, "Rollout", "web")[0].spec.strategy.blueGreen).toEqual({ activeService: "web", previewService: "web-preview", autoPromotionEnabled: true, autoPromotionSeconds: 600, scaleDownDelaySeconds: 30 });
    expect(find(objects, "Service", "web-preview")).toHaveLength(1);
    const preview = find(objects, "Ingress", "web-preview")[0];
    expect(preview.spec.rules[0].host).toBe("web-preview-shop.apps.example.com");
    expect(preview.spec.rules[0].http.paths[0].backend.service.name).toBe("web-preview");
    expect(preview.spec.tls).toEqual([{ hosts: ["web-preview-shop.apps.example.com"], secretName: "web-preview-tls" }]);
  });

  it("rejects options of the other strategy", () => {
    const bad = parseSpec(yaml("{ strategy: blueGreen, steps: [{ weight: 10 }] }"));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]!.message).toMatch(/steps are for canary/);
  });
});
