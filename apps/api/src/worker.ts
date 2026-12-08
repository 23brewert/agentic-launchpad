import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, createClusterRepository, createGatesRepository, createRepository, createUpgradePolicyRepository } from "@launchpad/db";
import { collectEvidence, VerifierConfig } from "@launchpad/verifier";
import { runtimeStatusSource } from "./gates/runtime.js";
import { createGateService } from "./gates/service.js";
import { effectiveUpgradePolicy } from "./upgrade-policy-routes.js";

/**
 * The gate worker: drains queued image evaluations. It runs cosign, syft and
 * trivy or grype, so it ships in its own image (apps/api/worker.Dockerfile)
 * and scales out by running more replicas; the queue uses SKIP LOCKED.
 */
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const env = process.env;
const config = VerifierConfig.parse(JSON.parse(await readFile(required("LAUNCHPAD_VERIFIER_CONFIG"), "utf8")));
const pollMs = Number(env.LAUNCHPAD_GATE_POLL_SECONDS ?? 5) * 1000;
const { db, close } = await connect(required("DATABASE_URL"));
const upgradePolicies = createUpgradePolicyRepository(db);
const service = createGateService(createGatesRepository(db), {
  evidenceMaxAgeMs: Number(env.LAUNCHPAD_GATE_EVIDENCE_MAX_AGE_HOURS ?? 24) * 3_600_000,
  runtimeStatus: runtimeStatusSource(createRepository(db), createClusterRepository(db)),
  upgradePolicy: async (projectId) => (await effectiveUpgradePolicy(upgradePolicies, projectId)).policy,
});

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    stopping = true;
  });
}

const log = (message: string) => console.log(JSON.stringify({ at: new Date().toISOString(), msg: message }));
log("gate worker started");
while (!stopping) {
  const worked = await service.runNext((ref, context) => collectEvidence(ref, config, undefined, undefined, context), log).catch((error: unknown) => {
    log(`worker error: ${(error as Error).message}`);
    return false;
  });
  if (!worked) await sleep(pollMs);
}
await close();
