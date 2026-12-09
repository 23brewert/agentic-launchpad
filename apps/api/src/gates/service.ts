import {
  parseImageRef,
  type EnvironmentTier,
  evaluateGate,
  type GateResult,
  ImageEvidence,
  type MergeResult,
  mergeThresholds,
  RECOMMENDED_COMPANY_THRESHOLDS,
  isRuntimeGateKey,
  nextTierIn,
  previousTierIn,
  type RuntimeEvidence,
  runtimeEvidence,
  type ThresholdLayer,
  type ThresholdLevel,
  thresholdsForTier,
  compromisedGateMode,
  type UpgradePolicy,
} from "@launchpad/core";
import { type Actor, type GatesRepository, type ImageRow, toBaseImageRule, toWaiver } from "@launchpad/db";
import type { RuntimeStatusSource } from "./runtime.js";

/** Collects evidence for a digest-pinned image; @launchpad/verifier in production. */
export type EvidenceCollector = (
  ref: string,
  context: { project?: { slug: string; repoUrl: string } },
) => Promise<{ evidence: ImageEvidence; warnings: string[] }>;

export interface GateServiceOptions {
  /** Evidence older than this is collected again before a promotion. */
  evidenceMaxAgeMs: number;
  now?: () => Date;
  /**
   * Latest status of a project's environment, for runtime thresholds such as
   * reliability.runtime_soak_hours. Without it those checks fail closed.
   */
  runtimeStatus?: RuntimeStatusSource;
  /**
   * The project's effective upgrade policy. With it, gates add
   * security.known_compromised and block or warn as the policy says.
   */
  upgradePolicy?: (projectId: string) => Promise<UpgradePolicy>;
}

const SYSTEM: Actor = { type: "system", id: "gate-worker" };
const MAX_ATTEMPTS = 3;

export function createGateService(gates: GatesRepository, options: GateServiceOptions) {
  const now = options.now ?? (() => new Date());

  /** Stored layers, with the recommended company layer until an admin sets one. */
  async function layers(projectId: string): Promise<Partial<Record<ThresholdLevel, ThresholdLayer>>> {
    const stored = await gates.layersForProject(projectId);
    return { company: RECOMMENDED_COMPANY_THRESHOLDS, ...stored };
  }

  async function effectiveThresholds(projectId: string): Promise<MergeResult & { layers: Partial<Record<ThresholdLevel, ThresholdLayer>> }> {
    const all = await layers(projectId);
    return { ...mergeThresholds(all), layers: all };
  }

  function evidenceOf(image: ImageRow): ImageEvidence | undefined {
    if (!image.evidence) return undefined;
    const parsed = ImageEvidence.safeParse(image.evidence);
    return parsed.success ? parsed.data : undefined;
  }

  function isFresh(image: ImageRow): boolean {
    return !!image.evidenceAt && now().getTime() - image.evidenceAt.getTime() <= options.evidenceMaxAgeMs;
  }

  /** Runtime evidence from the tier below, only when a runtime threshold applies to this tier. */
  async function runtimeFor(
    image: ImageRow,
    digest: string,
    tier: EnvironmentTier,
    effective: MergeResult["effective"],
  ): Promise<RuntimeEvidence | undefined> {
    if (!Object.keys(thresholdsForTier(effective, tier)).some(isRuntimeGateKey)) return undefined;
    const tiers = await gates.projectTiers(image.projectId);
    const from = previousTierIn(tiers, tier);
    const status = from && options.runtimeStatus ? await options.runtimeStatus(image.projectId, from) : undefined;
    const evidence = runtimeEvidence({ tier, digest, status, tiers });
    if (from && !options.runtimeStatus) evidence.reason = "this server does not read cluster status";
    return evidence;
  }

  /** Evaluates stored evidence against today's thresholds, allowlist and waivers. */
  async function evaluate(
    image: ImageRow,
    tier: EnvironmentTier,
  ): Promise<{ result: GateResult; thresholds: MergeResult["effective"] } | undefined> {
    const evidence = evidenceOf(image);
    if (!evidence) return undefined;
    const [{ effective }, rules, waivers, upgradePolicy] = await Promise.all([
      effectiveThresholds(image.projectId),
      gates.listBaseImageRules(),
      gates.listWaivers(image.projectId),
      options.upgradePolicy?.(image.projectId),
    ]);
    const runtime = await runtimeFor(image, evidence.digest, tier, effective);
    const tag = parseImageRef(image.ref).tag;
    const result = evaluateGate({
      evidence,
      tier,
      ...(tag !== undefined && { tag }),
      thresholds: effective,
      baseImageRules: rules.map(toBaseImageRule),
      waivers: waivers.map(toWaiver),
      now: now(),
      ...(runtime && { runtime }),
      ...(upgradePolicy && { compromised: compromisedGateMode(upgradePolicy) }),
    });
    return { result, thresholds: effective };
  }

  /**
   * Runs one queued evaluation: collect fresh evidence, evaluate, store. A dev
   * evaluation of an image that is not yet anywhere also decides its admission
   * to dev. Returns false when the queue is empty.
   */
  async function runNext(collect: EvidenceCollector, log: (msg: string) => void = () => {}): Promise<boolean> {
    const job = await gates.claimEvaluation();
    if (!job) return false;
    const image = await gates.getImage(job.imageId);
    if (!image) {
      await gates.failEvaluation(job.id, "image no longer exists", false);
      return true;
    }
    try {
      const project = await gates.getProjectRef(image.projectId);
      const { evidence, warnings } = await collect(image.ref, project ? { project } : {});
      for (const warning of warnings) log(`${image.digest}: ${warning}`);
      await gates.saveEvidence(image.id, evidence, now());
      const evaluated = (await evaluate({ ...image, evidence, evidenceAt: now() }, job.tier))!;
      await gates.completeEvaluation(job.id, evaluated.result, evaluated.thresholds);
      const entry = nextTierIn(await gates.projectTiers(image.projectId));
      if (job.tier === entry && (await gates.currentTier(image.id)) === undefined) {
        await gates.recordPromotion(SYSTEM, {
          imageId: image.id,
          projectId: image.projectId,
          fromTier: null,
          toTier: entry,
          outcome: evaluated.result.verdict === "pass" ? "admitted" : "blocked",
          blocking: evaluated.result.blocking,
          checks: evaluated.result.checks,
        });
      }
    } catch (error) {
      const message = (error as Error).message;
      log(`evaluation ${job.id} failed: ${message}`);
      await gates.failEvaluation(job.id, message, job.attempts < MAX_ATTEMPTS);
    }
    return true;
  }

  return { layers, effectiveThresholds, evaluate, isFresh, runNext };
}

export type GateService = ReturnType<typeof createGateService>;
