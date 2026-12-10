import { createAgentRequestRepository } from "@launchpad/db";
import type { CommandRunner } from "@launchpad/verifier";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_AGENT_SIGNER_IDENTITY, DEFAULT_AGENT_SIGNER_ISSUER } from "./agent-upgrade-routes.js";
import { verifiedDigest, verifyNextAgentUpgrade } from "./agent-upgrade-verify.js";
import { createTestApp, signInAsAdmin, type TestApp } from "./test-utils.js";

let t: TestApp;
let cookie: string;

beforeEach(async () => {
  t = await createTestApp({}, { agentImageRepository: "registry.example.internal/launchpad/cluster-agent" });
  cookie = await signInAsAdmin(t.app);
});

afterEach(async () => {
  await t.close();
});

type Method = "GET" | "POST";
async function call(method: Method, url: string, payload?: object, headers: Record<string, string> = { cookie }) {
  const res = await t.app.inject({ method, url, ...(payload ? { payload } : {}), headers });
  return { status: res.statusCode, body: res.body ? res.json() : undefined };
}

const DIGEST = `sha256:${"ab".repeat(32)}`;
const signer = { identityRegexp: DEFAULT_AGENT_SIGNER_IDENTITY, issuer: DEFAULT_AGENT_SIGNER_ISSUER };

function cosign(outcome: "ok" | "bad"): CommandRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async run(_command, args) {
      calls.push([...args]);
      if (outcome === "bad") return { exitCode: 1, stdout: "", stderr: "Error: no matching signatures: certificate identity mismatch" };
      return { exitCode: 0, stdout: JSON.stringify([{ critical: { image: { "docker-manifest-digest": DIGEST } } }]), stderr: "" };
    },
  };
}

async function register(version: string) {
  const token: string = (await call("POST", "/api/v1/clusters", { name: "rke2-dev", baseDomain: "apps.example.internal" })).body.token;
  const agent = { authorization: `Bearer ${token}` };
  await report(agent, version);
  return agent;
}

async function report(agent: Record<string, string>, version: string) {
  const res = await call("POST", "/api/v1/clusters/rke2-dev/status", { cluster: "rke2-dev", agentVersion: version, observedAt: new Date().toISOString(), environments: [] }, agent);
  expect(res.status).toBe(202);
}

describe("cluster agent upgrades", () => {
  it("verifies the signature, pins the digest and lets the agent upgrade itself", async () => {
    const agent = await register("0.0.9");
    const before = await call("GET", "/api/v1/clusters/rke2-dev/agent/upgrade");
    expect(before.body).toMatchObject({
      agentVersion: "0.0.9",
      controlPlaneVersion: "0.1.0",
      available: { version: "0.1.0", image: "registry.example.internal/launchpad/cluster-agent:0.1.0" },
      upgrades: [],
    });

    // Never ahead of the control plane.
    const ahead = await call("POST", "/api/v1/clusters/rke2-dev/agent/upgrade", { version: "0.2.0" });
    expect(ahead).toMatchObject({ status: 409, body: { error: "ahead_of_control_plane" } });

    const started = await call("POST", "/api/v1/clusters/rke2-dev/agent/upgrade", {});
    expect(started).toMatchObject({ status: 202, body: { upgrade: { state: "verifying", version: "0.1.0" } } });
    expect((await call("POST", "/api/v1/clusters/rke2-dev/agent/upgrade", {})).body.error).toBe("upgrade_in_progress");

    // Nothing reaches the agent before the signature is checked.
    expect((await call("GET", "/api/v1/clusters/rke2-dev/agent/requests?wait=0", undefined, agent)).body.items).toEqual([]);

    const requests = createAgentRequestRepository(t.conn.db);
    const runner = cosign("ok");
    expect(await verifyNextAgentUpgrade(requests, runner, { cosign: "cosign", signer })).toBe(true);
    expect(runner.calls[0]).toEqual([
      "verify",
      "--certificate-identity-regexp",
      DEFAULT_AGENT_SIGNER_IDENTITY,
      "--certificate-oidc-issuer",
      DEFAULT_AGENT_SIGNER_ISSUER,
      "--output",
      "json",
      "registry.example.internal/launchpad/cluster-agent:0.1.0",
    ]);
    expect(await verifyNextAgentUpgrade(requests, runner, { cosign: "cosign", signer })).toBe(false);

    const work = await call("GET", "/api/v1/clusters/rke2-dev/agent/requests?wait=0", undefined, agent);
    expect(work.body.items).toHaveLength(1);
    const item = work.body.items[0];
    expect(item).toMatchObject({ kind: "upgrade", request: { version: "0.1.0", pinned: `registry.example.internal/launchpad/cluster-agent@${DIGEST}` } });
    const done = await call(
      "POST",
      `/api/v1/clusters/rke2-dev/agent/requests/${item.id}`,
      { result: { deployment: "launchpad-system/cluster-agent", previousImage: "x:0.0.9", image: item.request.pinned } },
      agent,
    );
    expect(done.status).toBe(204);

    let view = await call("GET", "/api/v1/clusters/rke2-dev/agent/upgrade");
    expect(view.body.upgrades[0]).toMatchObject({ state: "done", running: false });
    await report(agent, "0.1.0");
    view = await call("GET", "/api/v1/clusters/rke2-dev/agent/upgrade");
    expect(view.body.upgrades[0]).toMatchObject({ state: "done", running: true });
    expect(view.body.available).toBeNull();
    expect((await call("POST", "/api/v1/clusters/rke2-dev/agent/upgrade", {})).body.error).toBe("not_newer");

    const audit = await call("GET", "/api/v1/audit?action=cluster.agent_upgrade");
    expect(JSON.stringify(audit.body)).toContain("cluster.agent_upgrade");
  });

  it("fails the upgrade when the signature does not verify, and can be cancelled", async () => {
    const agent = await register("0.0.9");
    await call("POST", "/api/v1/clusters/rke2-dev/agent/upgrade", {});
    const requests = createAgentRequestRepository(t.conn.db);
    await verifyNextAgentUpgrade(requests, cosign("bad"), { cosign: "cosign", signer });
    const view = await call("GET", "/api/v1/clusters/rke2-dev/agent/upgrade");
    expect(view.body.upgrades[0].state).toBe("failed");
    expect(view.body.upgrades[0].error).toContain("did not verify");
    expect((await call("GET", "/api/v1/clusters/rke2-dev/agent/requests?wait=0", undefined, agent)).body.items).toEqual([]);

    const again = await call("POST", "/api/v1/clusters/rke2-dev/agent/upgrade", {});
    expect(again.status).toBe(202);
    const cancelled = await call("POST", `/api/v1/clusters/rke2-dev/agent/upgrade/${again.body.upgrade.id}/cancel`);
    expect(cancelled).toMatchObject({ status: 200, body: { upgrade: { state: "failed" } } });
    expect(await verifyNextAgentUpgrade(requests, cosign("ok"), { cosign: "cosign", signer })).toBe(false);
  });

  it("reads one digest from cosign output", () => {
    expect(verifiedDigest(JSON.stringify([{ critical: { image: { "docker-manifest-digest": DIGEST } } }]))).toBe(DIGEST);
    const other = `sha256:${"cd".repeat(32)}`;
    expect(
      verifiedDigest(JSON.stringify([{ critical: { image: { "docker-manifest-digest": DIGEST } } }, { critical: { image: { "docker-manifest-digest": other } } }])),
    ).toBeUndefined();
    expect(verifiedDigest("")).toBeUndefined();
  });
});
