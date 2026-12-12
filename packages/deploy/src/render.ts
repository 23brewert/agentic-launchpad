import { stringify } from "yaml";
import { renderCatalog, type EnvVar, type GeneratedSecret } from "./catalog.js";
import {
  DEFAULT_OPERATOR_NAMESPACES,
  DEFAULT_QUOTAS,
  environmentName,
  RenderError,
  type IngressTls,
  type K8sObject,
  type RenderContext,
} from "./context.js";
import { LABELS, commonLabels, envPrefix, namespaceName } from "./labels.js";
import { type EgressRule, forTier, type HelperContainer, imageSlots, type Job, type LaunchpadSpec, type Service } from "./spec.js";
import { credentialsFor, registryPullSecretName, secretEnvVars, secretObjects } from "./secrets.js";

/**
 * The private CA bundle hosted apps can opt into with trustCA. A trust-manager
 * Bundle (deploy/trust/ca-bundle.yaml) or an admin fills this ConfigMap in
 * each project namespace.
 */
export const CA_BUNDLE_CONFIGMAP = "launchpad-ca-bundle";
export const CA_BUNDLE_MOUNT = "/etc/launchpad/ca";

export interface RenderedEnvironment {
  namespace: string;
  objects: K8sObject[];
  /** Secrets the cluster agent creates in the namespace; never written to Git. */
  generatedSecrets: GeneratedSecret[];
  /** Public URL of each service that has an ingress. */
  urls: Record<string, string>;
}

/** ConfigMap the cluster agent reads to learn which secrets to generate. */
export const GENERATED_SECRETS_CONFIGMAP = "launchpad-generated-secrets";

const DIGEST_REF = /^[^\s@]+@sha256:[a-f0-9]{64}$/;

/** The pinned image for one slot: a service name, service/container, or a job name (see imageSlots). */
function resolveImage(key: string, image: string, ctx: RenderContext): string {
  const pinned = ctx.images[key] ?? image;
  if (!DIGEST_REF.test(pinned)) {
    throw new RenderError(
      `"${key}" has no image pinned by digest for ${ctx.tier}; images must pass the gates and be referenced as repository@sha256:<digest>`,
    );
  }
  return pinned;
}

/** Env var prefix for one service's URLs, for example LAUNCHPAD_WEB_APP for service web-app. */
export function serviceUrlPrefix(name: string): string {
  return `LAUNCHPAD_${envPrefix(name)}`;
}

/** In-cluster URL of a service: its Kubernetes Service listens on port 80 in the same namespace. */
export function internalUrl(name: string): string {
  return `http://${name}`;
}

/** The TLS setting in effect: ctx.tls, else the legacy tlsClusterIssuer. */
export function ingressTls(ctx: RenderContext): IngressTls | undefined {
  if (ctx.tls?.issuer) return ctx.tls;
  return ctx.tlsClusterIssuer ? { issuer: ctx.tlsClusterIssuer, issuerKind: "ClusterIssuer", redirect: false } : undefined;
}

/** Which redirect mechanism the ingress class supports. */
export function redirectStyle(ingressClassName: string | undefined): "traefik" | "nginx" | undefined {
  const name = (ingressClassName ?? "").toLowerCase();
  if (name.includes("traefik")) return "traefik";
  if (name.includes("nginx")) return "nginx";
  return undefined;
}

/** Traefik Middleware that removes a service's path prefix (ingress.stripPath). */
export function stripMiddlewareName(service: string): string {
  return `${service}-strip-path`;
}

/** Name of the Traefik Middleware that redirects plain HTTP in each environment namespace. */
export const HTTPS_REDIRECT_MIDDLEWARE = "launchpad-https-redirect";

/** Public URL of a service with an ingress, as the platform serves it in this environment. */
export function publicUrl(svc: Service, ctx: RenderContext): string | undefined {
  if (!svc.ingress) return undefined;
  const path = svc.ingress.path === "/" ? "" : svc.ingress.path.replace(/\/+$/, "");
  return `${ingressTls(ctx) ? "https" : "http"}://${hostFor(svc, ctx)}${path}`;
}

/**
 * Every service gets the URLs of the app's services, so a front end never
 * hard-codes a hostname that changes per tier: LAUNCHPAD_<NAME>_URL inside
 * the cluster and LAUNCHPAD_<NAME>_PUBLIC_URL for those with an ingress.
 */
function serviceUrlEnv(spec: LaunchpadSpec, ctx: RenderContext): EnvVar[] {
  return spec.services.flatMap((s) => {
    const prefix = serviceUrlPrefix(s.name);
    const pub = publicUrl(s, ctx);
    return [
      ...(s.port !== undefined ? [{ name: `${prefix}_URL`, value: internalUrl(s.name) }] : []),
      ...(pub ? [{ name: `${prefix}_PUBLIC_URL`, value: pub }] : []),
    ];
  });
}

function hostFor(svc: Service, ctx: RenderContext, suffixLabel = ""): string {
  const label = `${svc.ingress?.host ?? svc.name}${suffixLabel}`;
  // The environment named prod gets the short host; every other one, prod-eu included, carries its name.
  const name = environmentName(ctx);
  const suffix = name === "prod" ? ctx.project : `${ctx.project}-${name}`;
  return `${label}-${suffix}.${ctx.baseDomain}`;
}

function namespaceObjects(spec: LaunchpadSpec, ctx: RenderContext, ns: string): K8sObject[] {
  const labels = commonLabels(ctx);
  const publicServices = spec.services.filter((s) => s.ports.some((p) => p.public)).length;
  const quota = ctx.quota ?? DEFAULT_QUOTAS[ctx.tier]!;
  return [
    {
      apiVersion: "v1",
      kind: "Namespace",
      metadata: {
        name: ns,
        labels: {
          ...labels,
          "pod-security.kubernetes.io/enforce": "restricted",
          "pod-security.kubernetes.io/enforce-version": "latest",
          "pod-security.kubernetes.io/warn": "restricted",
        },
      },
    },
    {
      apiVersion: "v1",
      kind: "ResourceQuota",
      metadata: { name: "launchpad-quota", namespace: ns, labels },
      spec: {
        hard: {
          "requests.cpu": quota.cpu,
          "limits.cpu": quota.cpu,
          "requests.memory": quota.memory,
          "limits.memory": quota.memory,
          "requests.storage": quota.storage,
          persistentvolumeclaims: String(quota.persistentVolumeClaims),
          pods: String(quota.pods),
          "services.loadbalancers": String(ctx.loadBalancers ? publicServices : 0),
          "services.nodeports": "0",
        },
      },
    },
    {
      // Defaults for containers the operators create without explicit resources,
      // so the quota above never blocks them.
      apiVersion: "v1",
      kind: "LimitRange",
      metadata: { name: "launchpad-defaults", namespace: ns, labels },
      spec: {
        limits: [
          {
            type: "Container",
            default: { cpu: "500m", memory: "512Mi" },
            defaultRequest: { cpu: "100m", memory: "128Mi" },
          },
        ],
      },
    },
  ];
}

/** Zero trust: deny everything, then allow only what the environment needs. */
function networkPolicies(spec: LaunchpadSpec, ctx: RenderContext, ns: string): K8sObject[] {
  const labels = commonLabels(ctx);
  const np = (name: string, body: Record<string, unknown>): K8sObject => ({
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: { name, namespace: ns, labels },
    spec: body,
  });
  const nsSelector = (name: string) => ({
    namespaceSelector: { matchLabels: { "kubernetes.io/metadata.name": name } },
  });
  const restricted = spec.services.filter((s) => s.network?.from !== undefined);
  const policies = [
    np("default-deny", { podSelector: {}, policyTypes: ["Ingress", "Egress"] }),
    // Services that list who may call them (network.from) are left out of
    // the open in-namespace ingress rule and get their own below. Apps
    // without such rules keep the single policy they always had.
    ...(restricted.length
      ? [
          np("allow-same-namespace", {
            podSelector: { matchExpressions: [{ key: LABELS.service, operator: "NotIn", values: restricted.map((s) => s.name) }] },
            policyTypes: ["Ingress"],
            ingress: [{ from: [{ podSelector: {} }] }],
          }),
          np("allow-same-namespace-egress", {
            podSelector: {},
            policyTypes: ["Egress"],
            egress: [{ to: [{ podSelector: {} }] }],
          }),
        ]
      : [
          np("allow-same-namespace", {
            podSelector: {},
            policyTypes: ["Ingress", "Egress"],
            ingress: [{ from: [{ podSelector: {} }] }],
            egress: [{ to: [{ podSelector: {} }] }],
          }),
        ]),
    ...restricted.map((svc) =>
      np(`allow-to-${svc.name}`, {
        podSelector: { matchLabels: { [LABELS.service]: svc.name } },
        policyTypes: ["Ingress"],
        ingress: svc.network!.from!.length
          ? [{ from: [{ podSelector: { matchExpressions: [{ key: LABELS.service, operator: "In", values: svc.network!.from! } ] } }] }]
          : [],
      }),
    ),
    np("allow-dns", {
      podSelector: {},
      policyTypes: ["Egress"],
      egress: [
        {
          to: [{ ...nsSelector("kube-system"), podSelector: { matchLabels: { "k8s-app": "kube-dns" } } }],
          ports: [
            { protocol: "UDP", port: 53 },
            { protocol: "TCP", port: 53 },
          ],
        },
      ],
    }),
  ];

  const exposed = spec.services.filter((s) => s.ingress);
  if (exposed.length > 0) {
    policies.push(
      np("allow-ingress-controller", {
        podSelector: { matchLabels: { [LABELS.exposed]: "true" } },
        policyTypes: ["Ingress"],
        ingress: [
          {
            from: (ctx.ingressControllerNamespaces?.length ? ctx.ingressControllerNamespaces : [ctx.ingressControllerNamespace ?? "kube-system"]).map(nsSelector),
            ports: [...new Set(exposed.map((s) => s.port))].map((port) => ({ protocol: "TCP", port })),
          },
        ],
      }),
    );
  }

  // TCP and UDP ports exposed through a load balancer: clients come from
  // anywhere, or only from the listed networks.
  for (const svc of spec.services) {
    const open = svc.ports.filter((p) => p.public);
    if (open.length === 0) continue;
    const ranges = [...new Set(open.flatMap((p) => p.sourceRanges ?? ["0.0.0.0/0", "::/0"]))];
    policies.push(
      np(`allow-public-${svc.name}`, {
        podSelector: { matchLabels: { [LABELS.service]: svc.name } },
        policyTypes: ["Ingress"],
        ingress: [{ from: ranges.map((cidr) => ({ ipBlock: { cidr } })), ports: open.map((p) => ({ protocol: p.protocol, port: p.port })) }],
      }),
    );
  }

  // Prometheus and other scrapers read metrics from services and catalog
  // exporters (Redis 9121, PostgreSQL 9187) on ports Launchpad does not know.
  if (ctx.monitoringNamespaces?.length) {
    policies.push(
      np("allow-monitoring", {
        podSelector: {},
        policyTypes: ["Ingress"],
        ingress: [{ from: ctx.monitoringNamespaces.map(nsSelector) }],
      }),
    );
  }

  const kinds = [...new Set(spec.dependencies.map((d) => d.kind))];
  if (kinds.length > 0) {
    const operatorNs = kinds.map((k) => ctx.operatorNamespaces?.[k] ?? DEFAULT_OPERATOR_NAMESPACES[k]);
    policies.push(
      np("allow-catalog-operators", {
        // Operators are cluster components; let them reach any pod here rather
        // than depend on each operator copying our labels onto its pods.
        podSelector: {},
        policyTypes: ["Ingress"],
        ingress: [{ from: operatorNs.map(nsSelector) }],
      }),
    );
  }
  // PostgreSQL and MinIO instance pods read their own state from the Kubernetes API.
  const apiClients: [string, string][] = [];
  if (kinds.includes("postgres")) apiClients.push(["postgres", "cnpg.io/cluster"]);
  if (kinds.includes("bucket")) apiClients.push(["bucket", "v1.min.io/tenant"]);
  for (const [kind, key] of apiClients) {
    policies.push(
      np(`allow-kube-api-${kind}`, {
        podSelector: { matchExpressions: [{ key, operator: "Exists" }] },
        policyTypes: ["Egress"],
        egress: [{ ports: [{ protocol: "TCP", port: 443 }, { protocol: "TCP", port: 6443 }] }],
      }),
    );
  }

  const cidrRules = (rules: EgressRule[]) =>
    rules
      .filter((r) => r.cidr)
      .map((rule) => ({ to: [{ ipBlock: { cidr: rule.cidr! } }], ports: rule.ports.map((port) => ({ protocol: "TCP", port })) }));
  const appWide = cidrRules(spec.egress);
  if (appWide.length > 0) {
    policies.push(
      np("allow-declared-egress", {
        podSelector: { matchExpressions: [{ key: LABELS.service, operator: "Exists" }] },
        policyTypes: ["Egress"],
        egress: appWide,
      }),
    );
  }
  for (const svc of [...spec.services.map((s) => ({ name: s.name, egress: s.network?.egress ?? [] })), ...spec.jobs]) {
    const own = cidrRules(svc.egress);
    if (own.length === 0) continue;
    policies.push(
      np(`allow-egress-${svc.name}`, {
        podSelector: { matchLabels: { [LABELS.service]: svc.name } },
        policyTypes: ["Egress"],
        egress: own,
      }),
    );
  }
  policies.push(...hostEgressPolicies(spec, ctx, ns));
  return policies;
}

/**
 * Egress to hostnames. Kubernetes NetworkPolicy matches addresses only, so
 * these render as CiliumNetworkPolicy toFQDNs, with Cilium's DNS proxy
 * watching lookups. Deploys to clusters without Cilium are refused before
 * this is committed (missing API cilium.io/v2).
 */
function hostEgressPolicies(spec: LaunchpadSpec, ctx: RenderContext, ns: string): K8sObject[] {
  const toFqdns = (rules: EgressRule[]) =>
    rules
      .filter((r) => r.host)
      .map((r) => ({
        toFQDNs: [r.host!.startsWith("*.") ? { matchPattern: r.host! } : { matchName: r.host! }],
        toPorts: [{ ports: r.ports.map((port) => ({ port: String(port), protocol: "TCP" })) }],
      }));
  const dnsRule = {
    toEndpoints: [{ matchLabels: { "k8s:io.kubernetes.pod.namespace": "kube-system", "k8s:k8s-app": "kube-dns" } }],
    toPorts: [{ ports: [{ port: "53", protocol: "ANY" }], rules: { dns: [{ matchPattern: "*" }] } }],
  };
  const cnp = (name: string, endpointSelector: Record<string, unknown>, egress: Record<string, unknown>[]): K8sObject => ({
    apiVersion: "cilium.io/v2",
    kind: "CiliumNetworkPolicy",
    metadata: { name, namespace: ns, labels: commonLabels(ctx) },
    spec: { endpointSelector, egress: [dnsRule, ...egress] },
  });
  const out: K8sObject[] = [];
  const appWide = toFqdns(spec.egress);
  if (appWide.length) out.push(cnp("allow-declared-hosts", { matchExpressions: [{ key: LABELS.service, operator: "Exists" }] }, appWide));
  for (const svc of [...spec.services.map((s) => ({ name: s.name, egress: s.network?.egress ?? [] })), ...spec.jobs]) {
    const own = toFqdns(svc.egress);
    if (own.length) out.push(cnp(`allow-hosts-${svc.name}`, { matchLabels: { [LABELS.service]: svc.name } }, own));
  }
  return out;
}

/** Env vars from inputs. Deploy checks first that every needed input is set; a gap here is a bug. Inputs not needed in this tier are left out. */
function inputEnvVars(svc: Pick<Service, "inputEnv">, ctx: RenderContext, spec: LaunchpadSpec): EnvVar[] {
  return Object.entries(svc.inputEnv).flatMap(([name, input]) => {
    const def = spec.inputs.find((i) => i.name === input);
    if (def?.tiers && !def.tiers.includes(ctx.tier)) return [];
    const value = ctx.inputs?.[input];
    if (value === undefined) throw new RenderError(`input "${input}" has no value for ${ctx.tier}; set it before deploying`);
    return [{ name, value }];
  });
}

const CONTAINER_SECURITY = {
  allowPrivilegeEscalation: false,
  readOnlyRootFilesystem: true,
  runAsNonRoot: true,
  capabilities: { drop: ["ALL"] },
};

/** A sidecar or init container: the pod's /tmp and CA, the service's connections, its own image and settings. */
function helperContainer(
  svc: Service,
  c: HelperContainer,
  ctx: RenderContext,
  spec: LaunchpadSpec,
  shared: EnvVar[],
  sidecar: boolean,
): Record<string, unknown> {
  const env: EnvVar[] = [...Object.entries(c.env).map(([name, value]) => ({ name, value })), ...secretEnvVars(c, spec), ...shared.filter((e) => !(e.name in c.env) && !(e.name in c.secretEnv))];
  return {
    name: c.name,
    image: resolveImage(`${svc.name}/${c.name}`, c.image, ctx),
    imagePullPolicy: "IfNotPresent",
    // A native sidecar: an init container that keeps running beside the app.
    ...(sidecar ? { restartPolicy: "Always" } : {}),
    ...(c.command ? { command: c.command } : {}),
    ...(c.args ? { args: c.args } : {}),
    ...(env.length ? { env } : {}),
    resources: { requests: { cpu: c.resources.cpu, memory: c.resources.memory }, limits: { cpu: c.resources.cpu, memory: c.resources.memory } },
    securityContext: CONTAINER_SECURITY,
    volumeMounts: [{ name: "tmp", mountPath: "/tmp" }, ...(svc.trustCA ? [{ name: "trusted-ca", mountPath: CA_BUNDLE_MOUNT, readOnly: true }] : [])],
  };
}

function serviceObjects(
  svc: Service,
  ctx: RenderContext,
  ns: string,
  connections: Record<string, EnvVar[]>,
  spec: LaunchpadSpec,
): K8sObject[] {
  const labels = { ...commonLabels(ctx), [LABELS.service]: svc.name, "app.kubernetes.io/name": svc.name };
  const selector = { [LABELS.project]: ctx.project, [LABELS.service]: svc.name };
  const podLabels = { ...labels, ...(svc.ingress ? { [LABELS.exposed]: "true" } : {}) };
  const replicas = forTier(svc.replicas, ctx.tier, ctx.tier === "prod" || ctx.tier === "stage" ? 2 : 1);

  const env: EnvVar[] = [
    ...Object.entries(svc.env).map(([name, value]) => ({ name, value })),
    ...svc.uses.flatMap((dep) => connections[dep] ?? []),
    ...secretEnvVars(svc, spec),
    ...inputEnvVars(svc, ctx, spec),
    ...serviceUrlEnv(spec, ctx),
    ...(svc.trustCA
      ? [
          { name: "NODE_EXTRA_CA_CERTS", value: `${CA_BUNDLE_MOUNT}/ca.crt` },
          { name: "SSL_CERT_DIR", value: `/etc/ssl/certs:${CA_BUNDLE_MOUNT}` },
        ]
      : []),
  ];
  const probePort = svc.healthCheck?.port ?? svc.port;
  // A worker without a port gets no probes: Kubernetes restarts it when it exits.
  const probe =
    probePort === undefined
      ? undefined
      : svc.healthCheck
        ? { httpGet: { path: svc.healthCheck.path, port: probePort } }
        : { tcpSocket: { port: probePort } };
  // A separate liveness path keeps a dependency outage from restarting pods
  // that only need to stop taking traffic.
  const liveness =
    probe && svc.healthCheck?.livenessPath && probePort !== undefined ? { httpGet: { path: svc.healthCheck.livenessPath, port: probePort } } : probe;

  // Private registries: the service account pulls with every credential that covers an image in the pod.
  const podImages = [resolveImage(svc.name, svc.image, ctx), ...[...svc.sidecars, ...svc.initContainers].map((c) => resolveImage(`${svc.name}/${c.name}`, c.image, ctx))];
  const pullSecrets = credentialsFor(podImages, ctx).map((c) => registryPullSecretName(c.name));
  // Helpers share the service's catalog connections, CA settings and URLs, not its own env.
  const sharedEnv: EnvVar[] = [
    ...svc.uses.flatMap((dep) => connections[dep] ?? []),
    ...serviceUrlEnv(spec, ctx),
    ...(svc.trustCA
      ? [
          { name: "NODE_EXTRA_CA_CERTS", value: `${CA_BUNDLE_MOUNT}/ca.crt` },
          { name: "SSL_CERT_DIR", value: `/etc/ssl/certs:${CA_BUNDLE_MOUNT}` },
        ]
      : []),
  ];
  // Sidecars first, so they are up before init containers that may need them (a database proxy for migrations).
  const initContainers = [
    ...svc.sidecars.map((c) => helperContainer(svc, c, ctx, spec, sharedEnv, true)),
    ...svc.initContainers.map((c) => helperContainer(svc, c, ctx, spec, sharedEnv, false)),
  ];
  const containerPorts = [
    ...(svc.port !== undefined ? [{ name: "http", containerPort: svc.port, protocol: "TCP" }] : []),
    ...svc.ports.map((p) => ({ name: p.name, containerPort: p.port, protocol: p.protocol })),
  ];
  const objects: K8sObject[] = [
    {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: { name: svc.name, namespace: ns, labels },
      automountServiceAccountToken: false,
      ...(pullSecrets.length ? { imagePullSecrets: pullSecrets.map((name) => ({ name })) } : {}),
    },
    {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: svc.name, namespace: ns, labels },
      spec: {
        replicas,
        revisionHistoryLimit: 5,
        selector: { matchLabels: selector },
        strategy: { type: "RollingUpdate", rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } },
        template: {
          metadata: { labels: podLabels },
          spec: {
            serviceAccountName: svc.name,
            automountServiceAccountToken: false,
            enableServiceLinks: false,
            securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
            ...(replicas > 1
              ? {
                  topologySpreadConstraints: [
                    {
                      maxSkew: 1,
                      topologyKey: "kubernetes.io/hostname",
                      whenUnsatisfiable: "ScheduleAnyway",
                      labelSelector: { matchLabels: selector },
                    },
                  ],
                }
              : {}),
            ...(initContainers.length ? { initContainers } : {}),
            containers: [
              {
                name: svc.name,
                image: resolveImage(svc.name, svc.image, ctx),
                imagePullPolicy: "IfNotPresent",
                ...(svc.command ? { command: svc.command } : {}),
                ...(svc.args ? { args: svc.args } : {}),
                ...(containerPorts.length ? { ports: containerPorts } : {}),
                ...(env.length > 0 ? { env } : {}),
                resources: {
                  requests: { cpu: svc.resources.cpu, memory: svc.resources.memory },
                  limits: { cpu: svc.resources.cpu, memory: svc.resources.memory },
                },
                ...(probe
                  ? {
                      readinessProbe: { ...probe, periodSeconds: 5, failureThreshold: 3 },
                      livenessProbe: { ...liveness, periodSeconds: 10, failureThreshold: 6 },
                      startupProbe: { ...probe, periodSeconds: 2, failureThreshold: 60 },
                    }
                  : {}),
                securityContext: CONTAINER_SECURITY,
                volumeMounts: [
                  { name: "tmp", mountPath: "/tmp" },
                  ...(svc.trustCA ? [{ name: "trusted-ca", mountPath: CA_BUNDLE_MOUNT, readOnly: true }] : []),
                ],
              },
            ],
            volumes: [
              { name: "tmp", emptyDir: { sizeLimit: svc.tmpSize } },
              ...(svc.trustCA
                ? [
                    {
                      name: "trusted-ca",
                      configMap: {
                        name: CA_BUNDLE_CONFIGMAP,
                        items: [{ key: "ca.crt", path: "ca.crt" }],
                        optional: true,
                      },
                    },
                  ]
                : []),
            ],
          },
        },
      },
    },
  ];
  if (svc.port !== undefined || svc.ports.length) {
    objects.push({
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: svc.name, namespace: ns, labels },
      spec: {
        type: "ClusterIP",
        selector,
        ports: [
          ...(svc.port !== undefined ? [{ name: "http", port: 80, targetPort: "http", protocol: "TCP" }] : []),
          ...svc.ports.map((p) => ({ name: p.name, port: p.port, targetPort: p.name, protocol: p.protocol })),
        ],
      },
    });
  }
  const open = svc.ports.filter((p) => p.public);
  if (open.length) {
    if (!ctx.loadBalancers) {
      throw new RenderError(
        `"${svc.name}" exposes ${open.map((p) => `${p.protocol} ${p.port}`).join(", ")} outside the cluster, but this cluster does not allow load balancers; an admin allows them on the cluster's Network tab, or remove public`,
        "load_balancers_not_allowed",
      );
    }
    const ranges = [...new Set(open.flatMap((p) => p.sourceRanges ?? []))];
    objects.push({
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: `${svc.name}-public`, namespace: ns, labels },
      spec: {
        type: "LoadBalancer",
        // Keep the client address, so network policies and logs see who connected.
        externalTrafficPolicy: "Local",
        selector,
        ports: open.map((p) => ({ name: p.name, port: p.port, targetPort: p.name, protocol: p.protocol })),
        ...(ranges.length && open.every((p) => p.sourceRanges) ? { loadBalancerSourceRanges: ranges } : {}),
      },
    });
  }

  if (replicas > 1) {
    objects.push({
      apiVersion: "policy/v1",
      kind: "PodDisruptionBudget",
      metadata: { name: svc.name, namespace: ns, labels },
      spec: { maxUnavailable: 1, selector: { matchLabels: selector } },
    });
  }

  if (svc.ingress) {
    const host = hostFor(svc, ctx);
    const tls = ingressTls(ctx);
    const annotations: Record<string, string> = {};
    const middlewares: string[] = [];
    const style = redirectStyle(ctx.ingressClassName);
    if (tls) {
      annotations[tls.issuerKind === "Issuer" ? "cert-manager.io/issuer" : "cert-manager.io/cluster-issuer"] = tls.issuer;
      if (tls.redirect && style === "traefik") middlewares.push(`${ns}-${HTTPS_REDIRECT_MIDDLEWARE}@kubernetescrd`);
      if (tls.redirect && style === "nginx") annotations["nginx.ingress.kubernetes.io/force-ssl-redirect"] = "true";
    }
    const strip = svc.ingress.stripPath ? svc.ingress.path.replace(/\/+$/, "") : undefined;
    if (strip) {
      if (style === "traefik") {
        middlewares.push(`${ns}-${stripMiddlewareName(svc.name)}@kubernetescrd`);
        objects.push({
          apiVersion: "traefik.io/v1alpha1",
          kind: "Middleware",
          metadata: { name: stripMiddlewareName(svc.name), namespace: ns, labels },
          spec: { stripPrefix: { prefixes: [strip] } },
        });
      } else if (style === "nginx") {
        annotations["nginx.ingress.kubernetes.io/use-regex"] = "true";
        annotations["nginx.ingress.kubernetes.io/rewrite-target"] = "/$2";
      } else {
        throw new RenderError(
          `"${svc.name}" sets ingress.stripPath, which Launchpad supports on Traefik and ingress-nginx; this cluster's ingress class is ${ctx.ingressClassName ?? "the default"}. Serve the path in the app instead, or leave stripPath out`,
          "strip_path_unsupported",
        );
      }
    }
    if (middlewares.length) annotations["traefik.ingress.kubernetes.io/router.middlewares"] = middlewares.join(",");
    const nginxRegex = strip && style === "nginx";
    objects.push({
      apiVersion: "networking.k8s.io/v1",
      kind: "Ingress",
      metadata: {
        name: svc.name,
        namespace: ns,
        labels,
        ...(Object.keys(annotations).length ? { annotations } : {}),
      },
      spec: {
        ...(ctx.ingressClassName ? { ingressClassName: ctx.ingressClassName } : {}),
        ...(tls ? { tls: [{ hosts: [host], secretName: `${svc.name}-tls` }] } : {}),
        rules: [
          {
            host,
            http: {
              paths: [
                {
                  // ingress-nginx strips with a regex path and rewrite-target /$2.
                  path: nginxRegex ? `${strip}(/|$)(.*)` : svc.ingress.path,
                  pathType: nginxRegex ? "ImplementationSpecific" : "Prefix",
                  backend: { service: { name: svc.name, port: { name: "http" } } },
                },
              ],
            },
          },
        ],
      },
    });
  }
  return applyRollout(svc, ctx, ns, labels, objects);
}

/** Whether a service releases with Argo Rollouts in this environment. */
export function rolloutActive(svc: Service, ctx: Pick<RenderContext, "tier">): boolean {
  return !!svc.rollout && (!svc.rollout.tiers || svc.rollout.tiers.includes(ctx.tier));
}

const DEFAULT_CANARY_STEPS = [
  { weight: 20, pause: "manual" },
  { weight: 50, pause: "5m" },
] as const;

/**
 * Swaps the service's Deployment for an Argo Rollout with the same pod
 * template. Canary on ingress-nginx splits traffic at the ingress; elsewhere
 * the split follows the share of pods. Blue-green keeps the old version
 * serving until a person (or autoPromote) switches the Service.
 */
function applyRollout(svc: Service, ctx: RenderContext, ns: string, labels: Record<string, string>, objects: K8sObject[]): K8sObject[] {
  if (!rolloutActive(svc, ctx)) return objects;
  const r = svc.rollout!;
  const deployment = objects.find((o) => o.kind === "Deployment")!;
  const spec: Record<string, unknown> = { ...(deployment.spec as Record<string, unknown>) };
  delete spec.strategy;
  const extra: K8sObject[] = [];
  const service = objects.find((o) => o.kind === "Service" && o.metadata.name === svc.name);
  const twin = (name: string): K8sObject => ({ ...service!, metadata: { ...service!.metadata, name } });
  let strategy: Record<string, unknown>;
  if (r.strategy === "canary") {
    const steps = (r.steps ?? DEFAULT_CANARY_STEPS).flatMap((step) => [
      { setWeight: step.weight },
      { pause: step.pause === "manual" ? {} : { duration: step.pause } },
    ]);
    const nginx = !!svc.ingress && redirectStyle(ctx.ingressClassName) === "nginx" && !!service;
    strategy = {
      canary: {
        steps,
        ...(nginx ? { canaryService: `${svc.name}-canary`, stableService: svc.name, trafficRouting: { nginx: { stableIngress: svc.name } } } : {}),
      },
    };
    if (nginx) extra.push(twin(`${svc.name}-canary`));
  } else {
    strategy = {
      blueGreen: {
        activeService: svc.name,
        previewService: `${svc.name}-preview`,
        autoPromotionEnabled: !!r.autoPromote,
        ...(r.autoPromote ? { autoPromotionSeconds: seconds(r.autoPromote) } : {}),
        scaleDownDelaySeconds: 30,
      },
    };
    extra.push(twin(`${svc.name}-preview`));
    if (r.preview && svc.ingress) {
      const ingress = objects.find((o) => o.kind === "Ingress")!;
      const host = hostFor(svc, ctx, "-preview");
      const body = ingress.spec as { rules: { host: string; http: { paths: { backend: { service: { name: string } } }[] } }[]; tls?: { hosts: string[]; secretName: string }[] };
      extra.push({
        ...ingress,
        metadata: { ...ingress.metadata, name: `${svc.name}-preview` },
        spec: {
          ...body,
          ...(body.tls ? { tls: [{ hosts: [host], secretName: `${svc.name}-preview-tls` }] } : {}),
          rules: body.rules.map((rule) => ({
            host,
            http: { paths: rule.http.paths.map((p) => ({ ...p, backend: { service: { ...p.backend.service, name: `${svc.name}-preview` } } })) },
          })),
        },
      });
    }
  }
  const rollout: K8sObject = {
    apiVersion: "argoproj.io/v1alpha1",
    kind: "Rollout",
    metadata: { name: svc.name, namespace: ns, labels },
    spec: { ...spec, strategy },
  };
  return [...objects.map((o) => (o === deployment ? rollout : o)), ...extra];
}

function seconds(duration: string): number {
  const n = Number(duration.slice(0, -1));
  return duration.endsWith("h") ? n * 3600 : duration.endsWith("m") ? n * 60 : n;
}

/** A CronJob with the same hardening as a service: no API token, non-root, read-only root, pinned digest. */
function jobObjects(job: Job, ctx: RenderContext, ns: string, connections: Record<string, EnvVar[]>, spec: LaunchpadSpec): K8sObject[] {
  const labels = { ...commonLabels(ctx), [LABELS.service]: job.name, "app.kubernetes.io/name": job.name };
  const image = resolveImage(job.name, job.image, ctx);
  const pullSecrets = credentialsFor([image], ctx).map((c) => registryPullSecretName(c.name));
  const env: EnvVar[] = [
    ...Object.entries(job.env).map(([name, value]) => ({ name, value })),
    ...job.uses.flatMap((dep) => connections[dep] ?? []),
    ...secretEnvVars(job, spec),
    ...inputEnvVars(job, ctx, spec),
    ...serviceUrlEnv(spec, ctx),
    ...(job.trustCA
      ? [
          { name: "NODE_EXTRA_CA_CERTS", value: `${CA_BUNDLE_MOUNT}/ca.crt` },
          { name: "SSL_CERT_DIR", value: `/etc/ssl/certs:${CA_BUNDLE_MOUNT}` },
        ]
      : []),
  ];
  return [
    {
      apiVersion: "v1",
      kind: "ServiceAccount",
      metadata: { name: job.name, namespace: ns, labels },
      automountServiceAccountToken: false,
      ...(pullSecrets.length ? { imagePullSecrets: pullSecrets.map((name) => ({ name })) } : {}),
    },
    {
      apiVersion: "batch/v1",
      kind: "CronJob",
      metadata: { name: job.name, namespace: ns, labels },
      spec: {
        schedule: job.schedule,
        ...(job.timeZone ? { timeZone: job.timeZone } : {}),
        concurrencyPolicy: job.concurrency,
        suspend: forTier(job.suspend, ctx.tier, false),
        successfulJobsHistoryLimit: 3,
        failedJobsHistoryLimit: 3,
        jobTemplate: {
          metadata: { labels },
          spec: {
            backoffLimit: job.retries,
            activeDeadlineSeconds: job.timeoutSeconds,
            ttlSecondsAfterFinished: 86400,
            template: {
              metadata: { labels },
              spec: {
                serviceAccountName: job.name,
                automountServiceAccountToken: false,
                enableServiceLinks: false,
                restartPolicy: "Never",
                securityContext: { runAsNonRoot: true, seccompProfile: { type: "RuntimeDefault" } },
                containers: [
                  {
                    name: job.name,
                    image,
                    imagePullPolicy: "IfNotPresent",
                    ...(job.command ? { command: job.command } : {}),
                    ...(job.args ? { args: job.args } : {}),
                    ...(env.length ? { env } : {}),
                    resources: { requests: { cpu: job.resources.cpu, memory: job.resources.memory }, limits: { cpu: job.resources.cpu, memory: job.resources.memory } },
                    securityContext: CONTAINER_SECURITY,
                    volumeMounts: [{ name: "tmp", mountPath: "/tmp" }, ...(job.trustCA ? [{ name: "trusted-ca", mountPath: CA_BUNDLE_MOUNT, readOnly: true }] : [])],
                  },
                ],
                volumes: [
                  { name: "tmp", emptyDir: { sizeLimit: job.tmpSize } },
                  ...(job.trustCA ? [{ name: "trusted-ca", configMap: { name: CA_BUNDLE_CONFIGMAP, items: [{ key: "ca.crt", path: "ca.crt" }], optional: true } }] : []),
                ],
              },
            },
          },
        },
      },
    },
  ];
}

/**
 * Renders every Kubernetes object for one project environment. Pure and
 * deterministic: the same spec and context always give the same output.
 */
export function renderEnvironment(spec: LaunchpadSpec, ctx: RenderContext): RenderedEnvironment {
  if (spec.metadata.name !== ctx.project) {
    throw new RenderError(
      `launchpad.yaml names the app "${spec.metadata.name}" but it is being deployed as project "${ctx.project}"`,
    );
  }
  const ns = namespaceName(ctx);
  const catalog = renderCatalog(spec.dependencies, ctx);
  const objects: K8sObject[] = [...namespaceObjects(spec, ctx, ns), ...networkPolicies(spec, ctx, ns)];

  if (catalog.secrets.length > 0) {
    objects.push({
      apiVersion: "v1",
      kind: "ConfigMap",
      metadata: {
        name: GENERATED_SECRETS_CONFIGMAP,
        namespace: ns,
        labels: { ...commonLabels(ctx), [LABELS.generatedSecrets]: "true" },
      },
      data: { "secrets.json": JSON.stringify(catalog.secrets, null, 2) },
    });
  }
  objects.push(...catalog.objects);
  objects.push(...secretObjects(spec, ctx, ns, imageSlots(spec).map((slot) => resolveImage(slot.key, slot.image, ctx))));

  const tls = ingressTls(ctx);
  if (tls?.redirect && redirectStyle(ctx.ingressClassName) === "traefik" && spec.services.some((svc) => svc.ingress)) {
    objects.push({
      apiVersion: "traefik.io/v1alpha1",
      kind: "Middleware",
      metadata: { name: HTTPS_REDIRECT_MIDDLEWARE, namespace: ns, labels: commonLabels(ctx) },
      spec: { redirectScheme: { scheme: "https", permanent: true } },
    });
  }

  const urls: Record<string, string> = {};
  for (const svc of spec.services) {
    objects.push(...serviceObjects(svc, ctx, ns, catalog.connections, spec));
    if (svc.ingress) {
      urls[svc.name] = `${ingressTls(ctx) ? "https" : "http"}://${hostFor(svc, ctx)}${svc.ingress.path}`;
    }
  }
  for (const job of spec.jobs) objects.push(...jobObjects(job, ctx, ns, catalog.connections, spec));
  return { namespace: ns, objects, generatedSecrets: catalog.secrets, urls };
}

/**
 * Serializes objects as a multi-document YAML stream. Written as YAML 1.1 so
 * strings such as "yes" and "on" are quoted: Kubernetes reads YAML 1.1 and
 * would otherwise turn them into booleans.
 */
export function toYaml(objects: K8sObject[]): string {
  return objects.map((o) => stringify(o, { lineWidth: 0, version: "1.1" })).join("---\n");
}
