import { describe, expect, it } from "vitest";
import agentYaml from "../../../../deploy/cluster-agent/agent.yaml?raw";
import { AGENT_IMAGE, agentDeployment, agentImageFor, agentManifest, caConfigMap, pemCertificates, rancherPrerequisite, CLUSTER_NAME, DEFAULT_AGENT_IMAGE, installCommands, manifestFileName, PROVIDERS, provider, rotateCommands } from "./clusterInstall.js";

const manifest = agentManifest({ cluster: "gke-prod", apiUrl: "https://launchpad.example.com/", token: "lp_ca_secret123" });

describe("cluster agent install manifest", () => {
  it("contains the namespace, role, token secret and agent in apply order", () => {
    const kinds = [...manifest.matchAll(/^kind: (\w+)$/gm)].map((m) => m[1]);
    expect(kinds).toEqual(["Namespace", "ServiceAccount", "ClusterRole", "ClusterRoleBinding", "Role", "RoleBinding", "Secret", "Deployment"]);
    expect(manifest.split(/^---$/m)).toHaveLength(8);
  });

  it("points the agent at this cluster and Launchpad", () => {
    expect(manifest).toMatch(/name: LAUNCHPAD_CLUSTER_NAME\n\s+value: "gke-prod"/);
    expect(manifest).toMatch(/name: LAUNCHPAD_API_URL\n\s+value: "https:\/\/launchpad.example.com"\n/);
    expect(manifest).not.toContain("rke2-dev");
  });

  it("stores the token in the secret the agent mounts", () => {
    expect(manifest).toMatch(/name: cluster-agent-token\n\s+namespace: launchpad-system\ntype: Opaque\nstringData:\n\s+token: "lp_ca_secret123"/);
    expect(manifest).toContain("secretName: cluster-agent-token");
    expect(manifest.match(/lp_ca_secret123/g)).toHaveLength(1);
  });

  it("uses the agent image from the wizard", () => {
    expect(manifest).toContain(`image: ${DEFAULT_AGENT_IMAGE}`);
    const mirrored = agentManifest({ cluster: "home", apiUrl: "https://lp.example.com", token: "t", image: "registry.example.internal:5000/launchpad/cluster-agent:v0.4.0" });
    expect(mirrored).toMatch(/^\s+image: registry\.example\.internal:5000\/launchpad\/cluster-agent:v0\.4\.0$/m);
    expect(mirrored).not.toContain(DEFAULT_AGENT_IMAGE);
    expect(AGENT_IMAGE.test(DEFAULT_AGENT_IMAGE)).toBe(true);
    expect(AGENT_IMAGE.test("ghcr.io/acme/agent@sha256:" + "a".repeat(64))).toBe(true);
    expect(AGENT_IMAGE.test("agent:nightly")).toBe(false);
    expect(AGENT_IMAGE.test("ghcr.io/acme/agent:main")).toBe(true);
    expect(agentDeployment(agentYaml, { cluster: "lab", apiUrl: "https://launchpad.example.com", image: "ghcr.io/acme/agent:main" })).toContain("imagePullPolicy: Always");
    expect(AGENT_IMAGE.test("ghcr.io/acme/agent:0.2.0-main.42")).toBe(true);
    expect(AGENT_IMAGE.test("ghcr.io/acme/agent:1.2.3@sha256:" + "b".repeat(64))).toBe(true);
    expect(agentImageFor("0.2.0-main.42")).toBe(DEFAULT_AGENT_IMAGE.replace(/:[^:/]+$/, ":0.2.0-main.42"));
    expect(agentImageFor("v0.3.0")).toMatch(/:0\.3\.0$/);
    expect(agentImageFor("dev")).toBe(DEFAULT_AGENT_IMAGE);
    expect(agentImageFor(null)).toBe(DEFAULT_AGENT_IMAGE);
    expect(AGENT_IMAGE.test("ghcr.io/acme/agent:main\n  evil: x")).toBe(false);
  });

  it("fills a template checked out with Windows line endings", () => {
    const crlf = agentYaml.replace(/\r?\n/g, "\r\n");
    const out = agentDeployment(crlf, { cluster: "local", apiUrl: "https://launchpad.example.com" });
    expect(out).toMatch(/name: LAUNCHPAD_CLUSTER_NAME\n\s+value: "local"/);
    expect(out).toMatch(/name: LAUNCHPAD_API_URL\n\s+value: "https:\/\/launchpad.example.com"/);
    expect(out).not.toContain("\r");
    expect(out).not.toContain("create secret generic");
    expect(out).not.toContain("rke2-dev");
  });

  it("refuses to hand out a manifest it could not fill", () => {
    expect(() => agentDeployment("kind: Deployment\n", { cluster: "local", apiUrl: "https://x.example.com" })).toThrow(/cluster name, Launchpad URL, agent image/);
  });

  it("drops the manual-install comments from the agent manifest", () => {
    expect(manifest).not.toContain("create secret generic");
  });

  it("keeps the agent least privileged", () => {
    expect(manifest).toContain("pod-security.kubernetes.io/enforce: restricted");
    // The only writes beyond creating secrets: patching its own Deployment, for
    // upgrades, and Argo Rollouts, for promote and abort.
    const writes = manifest.split(/^---$/m).filter((doc) => /verbs: \[.*\b(update|patch|delete|\*)\b/.test(doc));
    expect(writes).toHaveLength(2);
    const own = writes.find((doc) => doc.includes("kind: Role\n"));
    expect(own).toContain("namespace: launchpad-system");
    expect(own).toMatch(/resourceNames: \[cluster-agent\]\n\s+verbs: \[get, patch\]/);
    const cluster = writes.find((doc) => doc.includes("kind: ClusterRole\n")) ?? "";
    const writeRules = cluster.split(/\n\s+- apiGroups:/).filter((rule) => /verbs: \[.*\b(update|patch|delete|\*)\b/.test(rule));
    expect(writeRules.map((rule) => rule.trim().split("\n")[0])).toEqual(["[argoproj.io]", "[argoproj.io]"]);
    expect(cluster).not.toMatch(/verbs: \[.*\b(update|delete|\*)\b/);
  });
});

describe("providers", () => {
  it("covers GKE, EKS, AKS, RKE2 and other clusters", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual(["rke2", "gke", "eks", "aks", "other"]);
    expect(PROVIDERS.map((p) => p.ingressClass)).toEqual(["traefik", "gce", "alb", "webapprouting.kubernetes.azure.com", ""]);
  });

  it("fills provider commands from the details", () => {
    const gke = provider("gke").connect({ project: "acme-prod", location: "europe-west1" }, "gke-prod").map((c) => c.code).join("\n");
    expect(gke).toContain("gcloud container clusters get-credentials gke-prod");
    expect(gke).toContain("--location=europe-west1");
    expect(gke).toContain("--project=acme-prod");

    const eks = provider("eks").connect({ region: "us-east-1" }, "eks-dev").map((c) => c.code).join("\n");
    expect(eks).toContain("aws eks update-kubeconfig --region us-east-1 --name eks-dev");
    expect(eks).toContain("AmazonEKSClusterAdminPolicy");
    expect(eks).toContain("--access-scope type=cluster");

    const aks = provider("aks").connect({ resourceGroup: "rg-apps" }, "aks-dev").map((c) => c.code).join("\n");
    expect(aks).toContain("az aks get-credentials --resource-group rg-apps --name aks-dev");
    expect(aks).toContain("kubelogin convert-kubeconfig -l azurecli");

    expect(provider("rke2").connect({}, "rke2-dev")[0]!.code).toContain("/etc/rancher/rke2/rke2.yaml");
  });

  it("leaves placeholders when details are missing", () => {
    const eks = provider("eks").connect({}, "eks-dev").map((c) => c.code).join("\n");
    expect(eks).toContain("--region REGION");
    expect(eks).toContain("arn:aws:iam::ACCOUNT_ID:role/ROLE_NAME");
  });

  it("tells every provider to import the cluster into Rancher for Fleet", () => {
    for (const p of PROVIDERS) expect(p.prerequisites.join(" ")).toContain("Rancher");
  });
});

describe("commands", () => {
  it("applies and then removes the manifest file", () => {
    expect(manifestFileName("rke2-dev")).toBe("launchpad-agent-rke2-dev.yaml");
    expect(installCommands("rke2-dev")[0]!.code).toBe("kubectl apply -f launchpad-agent-rke2-dev.yaml\nrm launchpad-agent-rke2-dev.yaml");
  });

  it("replaces the token in place on rotation", () => {
    const code = rotateCommands("lp_ca_new").code;
    expect(code).toContain('--from-literal=token="lp_ca_new" --dry-run=client -o yaml | kubectl apply -f -');
    expect(code).toContain("rollout restart deployment/cluster-agent");
  });

  it("accepts only DNS label cluster names", () => {
    expect(CLUSTER_NAME.test("rke2-dev")).toBe(true);
    expect(CLUSTER_NAME.test("RKE2")).toBe(false);
    expect(CLUSTER_NAME.test("-dev")).toBe(false);
  });
});

describe("Rancher prerequisite", () => {
  it("asks for an import under the same name only with a central Rancher", () => {
    expect(rancherPrerequisite("central")).toContain("under the same name");
    expect(rancherPrerequisite("standalone")).not.toContain("under the same name");
    expect(rancherPrerequisite("standalone")).toContain("fleet-local");
  });
});

describe("private CA in the agent manifest", () => {
  const cert = "-----BEGIN CERTIFICATE-----\r\nMIIBszCCAVmgAwIBAgIUExample0000000000000000000000000wCgYIKoZIzj0E\r\nAwIwFzEVMBMGA1UEAwwMRXhhbXBsZSBSb290MB4XDTI2MTIwOTAwMDAwMFo=  \r\n-----END CERTIFICATE-----\r\n";

  it("finds certificates in pasted text and ignores the rest", () => {
    expect(pemCertificates("Example Root\n" + cert + "\n" + cert)).toHaveLength(2);
    expect(pemCertificates("not a cert")).toEqual([]);
    expect(pemCertificates("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----")).toEqual([]);
  });

  it("adds the launchpad-ca ConfigMap only when a CA is given", () => {
    const base = { cluster: "home-a", apiUrl: "https://launchpad.example.internal", token: "lp_ca_x" };
    expect(agentManifest(base)).not.toContain("kind: ConfigMap");
    const out = agentManifest({ ...base, caPem: cert });
    expect(out).toContain("kind: ConfigMap\nmetadata:\n  name: launchpad-ca\n  namespace: launchpad-system\ndata:\n  ca.crt: |\n    -----BEGIN CERTIFICATE-----\n");
    expect(out).not.toContain("\r");
    expect(out).toContain("    -----END CERTIFICATE-----\n---\n");
    // The Deployment mounts it.
    expect(out).toMatch(/name: ca\n\s+configMap:\n\s+name: launchpad-ca\n\s+optional: true/);
  });

  it("refuses a CA with no certificate", () => {
    expect(() => caConfigMap("hello")).toThrow(/no PEM certificate/);
  });
});
