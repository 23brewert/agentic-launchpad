// Install guide for the Launchpad cluster agent on each kind of cluster.
// Checked against the GKE, EKS, AKS and RKE2 docs on 2026-12-08; recheck when a provider changes its tooling.
import agentYamlRaw from "../../../../deploy/cluster-agent/agent.yaml?raw";
import rbacYamlRaw from "../../../../deploy/cluster-agent/rbac.yaml?raw";

/**
 * A checkout with Windows line endings (git core.autocrlf) bakes CRLF into
 * these files. JavaScript's `.` does not match `\r`, so normalize first.
 */
export const lf = (text: string) => text.replace(/\r\n?/g, "\n");
const agentYaml = lf(agentYamlRaw);
const rbacYaml = lf(rbacYamlRaw);

export type ProviderId = "rke2" | "gke" | "eks" | "aks" | "other";

export interface ProviderField {
  key: string;
  label: string;
  placeholder: string;
  hint?: string;
}

export interface Command {
  label: string;
  code: string;
}

export interface Provider {
  id: ProviderId;
  name: string;
  summary: string;
  /** Suggested ingress class for apps on this kind of cluster; admins can change it. */
  ingressClass: string;
  ingressHint: string;
  fields: ProviderField[];
  /** What must be true before installing, in order. */
  prerequisites: string[];
  /** Commands that point kubectl at the cluster with enough rights to create a ClusterRole. */
  connect: (values: Record<string, string>, cluster: string) => Command[];
  docsUrl: string;
}

const v = (values: Record<string, string>, key: string, fallback: string) => values[key]?.trim() || fallback;

export const RANCHER_IMPORT =
  "Import the cluster into Rancher (Cluster Management, Import Existing) under the same name you give it here, so Fleet can deploy to it. Clusters Rancher created are already imported.";

/** The Rancher prerequisite for each way Fleet can reach the cluster. */
export function rancherPrerequisite(mode: "central" | "standalone"): string {
  return mode === "standalone"
    ? "Rancher runs on this cluster, where Fleet calls it local. Once registered, apply the root GitRepo shown at the end (and on the cluster's Fleet tab) on this cluster, with a Git read secret in fleet-local, so its Fleet deploys only the environments placed here."
    : RANCHER_IMPORT + " Apply the central root GitRepo once on the Rancher cluster (shown at the end, and on each cluster's Fleet tab).";
}
const OPERATORS =
  "Install the catalog operators once if projects will use PostgreSQL, Redis or buckets: CloudNativePG, the OT-Container-Kit Redis operator and the MinIO operator (see docs/deploy.md). If projects read secrets from a secret manager, also install the External Secrets Operator (see Admin, Secret stores).";
const EGRESS = "The cluster can reach this Launchpad URL over HTTPS (port 443) from its pods.";

export const PROVIDERS: Provider[] = [
  {
    id: "rke2",
    name: "RKE2 on premises",
    summary: "Rancher's Kubernetes distribution on your own servers or VMs.",
    ingressClass: "traefik",
    ingressHint: "RKE2 deploys Traefik by default from v1.36; clusters upgraded from older versions may still use nginx.",
    fields: [],
    prerequisites: [
      RANCHER_IMPORT,
      "You can run kubectl on a server node, or have a kubeconfig with cluster-admin rights.",
      EGRESS + " Allow it through any proxy or firewall in front of the cluster.",
      OPERATORS,
    ],
    connect: () => [
      {
        label: "On an RKE2 server node",
        code: [
          "export KUBECONFIG=/etc/rancher/rke2/rke2.yaml",
          'export PATH="$PATH:/var/lib/rancher/rke2/bin"',
          "kubectl get nodes",
        ].join("\n"),
      },
    ],
    docsUrl: "https://docs.rke2.io/cluster_access",
  },
  {
    id: "gke",
    name: "Google Kubernetes Engine",
    summary: "GKE Standard or Autopilot on Google Cloud.",
    ingressClass: "gce",
    ingressHint: "gce is the GKE external Application Load Balancer; use gce-internal for internal-only apps.",
    fields: [
      { key: "project", label: "Google Cloud project ID", placeholder: "my-project" },
      { key: "location", label: "Cluster location", placeholder: "us-central1", hint: "A region for regional clusters, a zone for zonal ones." },
    ],
    prerequisites: [
      RANCHER_IMPORT,
      "The Google Cloud CLI and the gke-gcloud-auth-plugin are installed, and you are signed in with gcloud auth login.",
      "Your account has the Kubernetes Engine Admin role (roles/container.admin) on the project, so it can create cluster roles.",
      EGRESS + " Private clusters need Cloud NAT for outbound traffic.",
      OPERATORS,
    ],
    connect: (values, cluster) => [
      { label: "Install the auth plugin (once)", code: "gcloud components install gke-gcloud-auth-plugin" },
      {
        label: "Point kubectl at the cluster",
        code: `gcloud container clusters get-credentials ${cluster} \\\n  --location=${v(values, "location", "LOCATION")} \\\n  --project=${v(values, "project", "PROJECT_ID")}\nkubectl get nodes`,
      },
    ],
    docsUrl: "https://cloud.google.com/kubernetes-engine/docs/how-to/cluster-access-for-kubectl",
  },
  {
    id: "eks",
    name: "Amazon EKS",
    summary: "Elastic Kubernetes Service on AWS.",
    ingressClass: "alb",
    ingressHint: "alb needs the AWS Load Balancer Controller installed in the cluster.",
    fields: [
      { key: "region", label: "AWS region", placeholder: "us-east-1" },
      {
        key: "principal",
        label: "Your IAM role or user ARN",
        placeholder: "arn:aws:iam::111122223333:role/platform-admin",
        hint: "Optional. Fills in the access entry commands if your identity cannot administer the cluster yet.",
      },
    ],
    prerequisites: [
      RANCHER_IMPORT,
      "The AWS CLI v2 is installed and signed in (aws sts get-caller-identity works).",
      "Your IAM identity has an EKS access entry with AmazonEKSClusterAdminPolicy. The commands below add one; run them as someone who already has access.",
      EGRESS + " Nodes in private subnets need a NAT gateway.",
      OPERATORS,
    ],
    connect: (values, cluster) => {
      const region = v(values, "region", "REGION");
      const principal = v(values, "principal", "arn:aws:iam::ACCOUNT_ID:role/ROLE_NAME");
      return [
        {
          label: "Grant cluster admin to your identity (only if you do not have it yet)",
          code: [
            `aws eks create-access-entry --region ${region} --cluster-name ${cluster} \\\n  --principal-arn ${principal}`,
            `aws eks associate-access-policy --region ${region} --cluster-name ${cluster} \\\n  --principal-arn ${principal} \\\n  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \\\n  --access-scope type=cluster`,
          ].join("\n"),
        },
        {
          label: "Point kubectl at the cluster",
          code: `aws eks update-kubeconfig --region ${region} --name ${cluster}\nkubectl get nodes`,
        },
      ];
    },
    docsUrl: "https://docs.aws.amazon.com/eks/latest/userguide/access-entries.html",
  },
  {
    id: "aks",
    name: "Azure Kubernetes Service",
    summary: "AKS on Microsoft Azure.",
    ingressClass: "webapprouting.kubernetes.azure.com",
    ingressHint:
      "The application routing add-on (az aks approuting enable). Its NGINX gets security fixes only through November 2026; plan a Gateway API move.",
    fields: [{ key: "resourceGroup", label: "Resource group", placeholder: "rg-platform" }],
    prerequisites: [
      RANCHER_IMPORT,
      "The Azure CLI is installed and signed in with az login. Clusters using Microsoft Entra ID also need kubelogin (az aks install-cli installs it).",
      'Your account has the "Azure Kubernetes Service RBAC Cluster Admin" role on the cluster, or cluster-admin in Kubernetes RBAC.',
      EGRESS,
      OPERATORS,
    ],
    connect: (values, cluster) => [
      {
        label: "Point kubectl at the cluster",
        code: [
          `az aks get-credentials --resource-group ${v(values, "resourceGroup", "RESOURCE_GROUP")} --name ${cluster}`,
          "# Microsoft Entra ID clusters: use your Azure CLI sign-in",
          "kubelogin convert-kubeconfig -l azurecli",
          "kubectl get nodes",
        ].join("\n"),
      },
    ],
    docsUrl: "https://learn.microsoft.com/azure/aks/kubelogin-authentication",
  },
  {
    id: "other",
    name: "Other Kubernetes",
    summary: "Any conformant cluster you can reach with kubectl.",
    ingressClass: "",
    ingressHint: "Leave empty to use the cluster's default ingress class.",
    fields: [],
    prerequisites: [RANCHER_IMPORT, "kubectl points at the cluster with cluster-admin rights.", EGRESS, OPERATORS],
    connect: () => [{ label: "Check you are on the right cluster", code: "kubectl config current-context\nkubectl get nodes" }],
    docsUrl: "https://kubernetes.io/docs/tasks/access-application-cluster/configure-access-multiple-clusters/",
  },
];

export function provider(id: ProviderId): Provider {
  return PROVIDERS.find((p) => p.id === id)!;
}

const quote = (value: string) => JSON.stringify(value);

/** The agent image in deploy/cluster-agent/agent.yaml, used when the wizard's image field is left as is. */
export const DEFAULT_AGENT_IMAGE = /^\s+image: (\S+)$/m.exec(agentYaml)![1]!;

/**
 * The agent image matching the Launchpad this portal talks to: the same
 * repository, tagged with the server's image version, so a cluster runs the
 * same build as the server by default. Falls back to the release in the manifest.
 */
export function agentImageFor(imageVersion: string | null | undefined): string {
  if (!imageVersion || !/^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(imageVersion)) return DEFAULT_AGENT_IMAGE;
  return DEFAULT_AGENT_IMAGE.replace(/:[^:/]+$/, `:${imageVersion.replace(/^v/, "")}`);
}

/** An image reference the wizard accepts: registry/path[:tag][@sha256:digest], no spaces or quotes. */
/** A full image reference with a version tag (1.4.2, 0.2.0-main.42), main or latest, or a digest. */
export const AGENT_IMAGE =
  /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]+)?(\/[a-z0-9._-]+)+((:(v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?|main|latest))(@sha256:[a-f0-9]{64})?|@sha256:[a-f0-9]{64})$/;

/**
 * The full install manifest: the agent's least-privilege RBAC and namespace,
 * its token secret, and its Deployment pointed at this cluster and Launchpad.
 * Built from deploy/cluster-agent so the wizard and the docs never drift.
 */
export function agentManifest(input: { cluster: string; apiUrl: string; token: string; image?: string; caPem?: string }): string {
  const ca = input.caPem?.trim() ? [caConfigMap(input.caPem), "---"] : [];
  return [
    `# Launchpad cluster agent for ${input.cluster}. Contains a secret: delete this file after applying.`,
    rbacYaml.trim(),
    "---",
    agentSecret(input.token),
    "---",
    ...ca,
    agentDeployment(agentYaml, input).trim(),
    "",
  ].join("\n");
}

const PEM_CERT = /-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----/g;

/**
 * The PEM certificates in pasted text, normalized, or an empty list when it
 * holds none. Anything around the certificates (titles, keys) is dropped.
 */
export function pemCertificates(text: string): string[] {
  const clean = lf(text)
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
  return clean.match(PEM_CERT) ?? [];
}

/** ConfigMap launchpad-ca, which the agent mounts at /etc/launchpad/ca. */
export function caConfigMap(pem: string): string {
  const certs = pemCertificates(pem);
  if (certs.length === 0) throw new Error("the private CA holds no PEM certificate");
  const body = certs.join("\n").split("\n").map((line) => `    ${line}`);
  return ["apiVersion: v1", "kind: ConfigMap", "metadata:", "  name: launchpad-ca", "  namespace: launchpad-system", "data:", "  ca.crt: |", ...body].join("\n");
}

function agentSecret(token: string): string {
  return [
    "apiVersion: v1",
    "kind: Secret",
    "metadata:",
    "  name: cluster-agent-token",
    "  namespace: launchpad-system",
    "type: Opaque",
    "stringData:",
    `  token: ${quote(token)}`,
  ].join("\n");
}

/**
 * Fills the agent Deployment template with this cluster's values. Throws when
 * a value could not be placed, so the wizard never hands out a manifest that
 * silently points at the example cluster.
 */
export function agentDeployment(template: string, input: { cluster: string; apiUrl: string; image?: string }): string {
  const image = input.image?.trim() || DEFAULT_AGENT_IMAGE;
  const out = lf(template)
    .replace(/^#.*\n/gm, "")
    .replace(/^(\s+image: )\S+$/m, `$1${image}`)
    // main and latest move, so pull on every start to follow them.
    .replace(/^(\s+)(image: \S+:(?:main|latest))$/m, `$1$2\n$1imagePullPolicy: Always`)
    .replace(/(name: LAUNCHPAD_CLUSTER_NAME\n\s+value: ).*/, `$1${quote(input.cluster)}`)
    .replace(/(name: LAUNCHPAD_API_URL\n\s+value: ).*/, `$1${quote(input.apiUrl.replace(/\/+$/, ""))}`);
  const missing = [
    out.includes(`value: ${quote(input.cluster)}`) ? undefined : "cluster name",
    /name: LAUNCHPAD_API_URL\n\s+value: "/.test(out) ? undefined : "Launchpad URL",
    out.includes(`image: ${image}\n`) ? undefined : "agent image",
  ].filter(Boolean);
  if (missing.length) throw new Error(`could not set the ${missing.join(", ")} in the agent manifest`);
  return out;
}

export function manifestFileName(cluster: string): string {
  return `launchpad-agent-${cluster}.yaml`;
}

export function installCommands(cluster: string): Command[] {
  const file = manifestFileName(cluster);
  return [
    { label: "Apply the manifest you downloaded", code: `kubectl apply -f ${file}\nrm ${file}` },
    {
      label: "Check the agent started",
      code: "kubectl -n launchpad-system rollout status deployment/cluster-agent\nkubectl -n launchpad-system logs deployment/cluster-agent --tail=20",
    },
  ];
}

/** After a token rotation: replace the secret in place and restart the agent. */
export function rotateCommands(token: string): Command {
  return {
    label: "Replace the token on the cluster",
    code: [
      "kubectl -n launchpad-system create secret generic cluster-agent-token \\",
      `  --from-literal=token=${quote(token)} --dry-run=client -o yaml | kubectl apply -f -`,
      "kubectl -n launchpad-system rollout restart deployment/cluster-agent",
    ].join("\n"),
  };
}

export const CLUSTER_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
