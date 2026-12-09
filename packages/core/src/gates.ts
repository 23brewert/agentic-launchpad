import { z } from "zod";
import { ENVIRONMENT_TIERS, EnvironmentRef, EnvironmentTier } from "./environments.js";
import { isRuntimeGateKey, type RuntimeEvidence } from "./runtime.js";
import { type EffectiveThreshold, type ThresholdLayer, ThresholdSetting } from "./thresholds.js";

/**
 * The gate engine. A verifier collects evidence about an image digest
 * (signature, provenance, SBOM, vulnerability scan, base image, policy results
 * and metrics that CI attests to). `evaluateGate` compares that evidence with
 * the effective thresholds for a tier and the base image allowlist, applies
 * waivers, and returns one check per rule plus a verdict. It is pure so the
 * API, the worker and the MCP server all reach the same answer.
 *
 * Nothing here depends on the language the app is written in: every input is
 * either an OCI artifact (signature, attestation, SBOM) or a number CI reports.
 */

export const GateCategory = z.enum(["quality", "security", "reliability"]);
export type GateCategory = z.infer<typeof GateCategory>;

// ---------------------------------------------------------------- image refs

const DIGEST = /^sha256:[a-f0-9]{64}$/;
export const Digest = z.string().regex(DIGEST, "sha256:<64 hex>");

export interface ImageRef {
  /** Registry host, for example ghcr.io. Docker Hub is docker.io. */
  registry: string;
  /** Repository path, for example acme/payments. */
  repository: string;
  tag?: string;
  digest?: string;
}

/**
 * Parses an OCI image reference. Short Docker Hub names are expanded, so
 * `node:26` becomes docker.io/library/node with tag 26.
 */
export function parseImageRef(ref: string): ImageRef {
  let rest = ref.trim();
  let digest: string | undefined;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) throw new Error(`invalid digest in ${ref}`);
  }
  let tag: string | undefined;
  const lastSlash = rest.lastIndexOf("/");
  const colon = rest.lastIndexOf(":");
  if (colon > lastSlash) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const parts = rest.split("/");
  const first = parts[0] ?? "";
  const hasRegistry = parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
  const registry = hasRegistry ? first : "docker.io";
  let repository = hasRegistry ? parts.slice(1).join("/") : rest;
  if (registry === "docker.io" && !repository.includes("/")) repository = `library/${repository}`;
  if (!repository || !/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/.test(repository)) {
    throw new Error(`invalid repository in ${ref}`);
  }
  if (tag !== undefined && !/^[\w][\w.-]{0,127}$/.test(tag)) throw new Error(`invalid tag in ${ref}`);
  return { registry, repository, ...(tag !== undefined && { tag }), ...(digest && { digest }) };
}

export function formatImageRef(ref: ImageRef): string {
  return `${ref.registry}/${ref.repository}${ref.tag ? `:${ref.tag}` : ""}${ref.digest ? `@${ref.digest}` : ""}`;
}

/** Tags that name a moving target. An image may carry them too, but is registered by a version tag. */
export const MOVING_TAGS = ["latest", "main", "master", "develop", "dev", "edge", "nightly", "stable", "staging", "prod", "production"] as const;

/**
 * Images are registered by version tag and digest, such as
 * ghcr.io/acme/shop:1.4.2@sha256:...: the digest is what runs, the version is
 * what people and promotions refer to. An image that is also tagged latest or
 * main is fine; register it by its version tag.
 */
export const VersionedImageRef = z.string().superRefine((value, ctx) => {
  let ref: ImageRef;
  try {
    ref = parseImageRef(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: (error as Error).message });
    return;
  }
  const example = `${ref.registry}/${ref.repository}:1.4.2@${ref.digest ?? "sha256:<digest>"}`;
  if (!ref.digest) {
    ctx.addIssue({ code: "custom", message: `image reference must be pinned by digest; use ${example}` });
  }
  if (!ref.tag) {
    ctx.addIssue({ code: "custom", message: `image reference needs a version tag; tag the build with a semantic version and register ${example}` });
  } else if (!isSemverTag(ref.tag)) {
    const moving = (MOVING_TAGS as readonly string[]).includes(ref.tag.toLowerCase());
    ctx.addIssue({
      code: "custom",
      message: moving
        ? `"${ref.tag}" moves with every build, so it cannot identify a release; push the same image with a version tag too and register ${example}`
        : `tag "${ref.tag}" is not a semantic version; tag the build like 1.4.2 or 1.4.2-rc.1 and register ${example}`,
    });
  }
});

/** Images are registered by digest only: tags move, digests do not. */
export const PinnedImageRef = z.string().refine(
  (value) => {
    try {
      return parseImageRef(value).digest !== undefined;
    } catch {
      return false;
    }
  },
  { message: "image reference must be pinned by digest (name@sha256:...)" },
);

// ------------------------------------------------------------------ evidence

export const SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export const Severity = z.enum(SEVERITIES);
export type Severity = z.infer<typeof Severity>;

const Counts = z.object({
  critical: z.number().int().min(0),
  high: z.number().int().min(0),
  medium: z.number().int().min(0),
  low: z.number().int().min(0),
  unknown: z.number().int().min(0),
});

export const VulnerabilityFinding = z.object({
  id: z.string(),
  aliases: z.array(z.string()).default([]),
  severity: Severity,
  package: z.string(),
  version: z.string(),
  fixedIn: z.string().optional(),
});
export type VulnerabilityFinding = z.infer<typeof VulnerabilityFinding>;

export const BuildOrigin = z.enum(["ci", "local", "unknown"]);
export type BuildOrigin = z.infer<typeof BuildOrigin>;

export const ImageEvidence = z.object({
  digest: Digest,
  collectedAt: z.string().datetime(),
  signature: z.object({
    verified: z.boolean(),
    identity: z.string().optional(),
    issuer: z.string().optional(),
    error: z.string().optional(),
  }),
  provenance: z.object({
    verified: z.boolean(),
    origin: BuildOrigin.default("unknown"),
    builderId: z.string().optional(),
    sourceRepo: z.string().optional(),
    sourceRef: z.string().optional(),
    error: z.string().optional(),
  }),
  sbom: z.object({
    present: z.boolean(),
    format: z.enum(["cyclonedx", "spdx"]).optional(),
    components: z.number().int().min(0).optional(),
    source: z.enum(["attestation", "generated"]).optional(),
  }),
  /** Absent when the scan could not run; the vulnerability checks then fail. */
  vulnerabilities: z
    .object({
      scanner: z.string(),
      counts: Counts,
      /** Counts limited to findings with a fixed version available. */
      fixable: Counts,
      findings: z.array(VulnerabilityFinding).default([]),
    })
    .optional(),
  baseImage: z.object({ ref: z.string().optional(), digest: Digest.optional() }).default({}),
  /**
   * The image's OCI config, for platform policies. Environment variable names
   * only: values can hold secrets and are never stored.
   */
  config: z
    .object({
      user: z.string().optional(),
      os: z.string().optional(),
      architecture: z.string().optional(),
      exposedPorts: z.array(z.string()).default([]),
      envNames: z.array(z.string()).default([]),
      labels: z.record(z.string(), z.string()).default({}),
      entrypoint: z.array(z.string()).default([]),
      cmd: z.array(z.string()).default([]),
      healthcheck: z.boolean().default(false),
    })
    .optional(),
  /**
   * Policy results, one per rule. Ids starting with `kyverno/` come from the
   * platform's own Kyverno run; the rest are attested by CI.
   */
  policy: z
    .array(
      z.object({
        id: z.string().min(1),
        category: GateCategory.default("security"),
        passed: z.boolean(),
        message: z.string().optional(),
      }),
    )
    .default([]),
  /**
   * Numbers attested by CI, keyed like thresholds: quality.coverage_pct,
   * quality.tests_failed, reliability.startup_seconds and so on.
   */
  metrics: z.record(z.string(), z.number()).default({}),
});
export type ImageEvidence = z.infer<typeof ImageEvidence>;

// ---------------------------------------------------------------- thresholds

/**
 * Well-known threshold keys. Any other `quality.*` or `reliability.*` key is
 * compared against the metric of the same name. A key may be scoped to one
 * tier with an `@tier` suffix (security.vulns.high@prod), which wins over the
 * unscoped key for that tier.
 */
export const GATE_KEYS = {
  signatureRequired: "security.signature_required",
  provenanceRequired: "security.provenance_required",
  ciBuildRequired: "security.ci_build_required",
  sbomRequired: "security.sbom_required",
  baseImageAllowlisted: "security.base_image_allowlisted",
  vulnsCritical: "security.vulns.critical",
  vulnsHigh: "security.vulns.high",
  vulnsMedium: "security.vulns.medium",
  fixableCritical: "security.vulns.fixable_critical",
  fixableHigh: "security.vulns.fixable_high",
  /** Set by the upgrade policy, not by thresholds: see compromisedPackages. */
  knownCompromised: "security.known_compromised",
  /** 0 off, 1 warn, 2 required: the image tag must be a semantic version. */
  semverTag: "quality.semver_tag",
} as const;

/** Values of the quality.semver_tag threshold. Higher is stricter, so teams can raise warn to required. */
export const SEMVER_TAG = { off: 0, warn: 1, required: 2 } as const;

/** Semantic Versioning 2.0.0, with an optional leading v (v1.2.3, 1.2.3-rc.1+build.5). */
const SEMVER =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** Whether a tag is a semantic version, for example 1.4.2 or v2.0.0-rc.1. */
export function isSemverTag(tag: string | undefined): boolean {
  return tag !== undefined && SEMVER.test(tag);
}

function semverCheck(tag: string | undefined, threshold: EffectiveThreshold): GateCheck | undefined {
  const level = threshold.direction === "min" ? threshold.value : 0;
  if (level < SEMVER_TAG.warn) return undefined;
  const ok = isSemverTag(tag);
  const bad: CheckStatus = level >= SEMVER_TAG.required ? "fail" : "warn";
  return {
    id: GATE_KEYS.semverTag,
    category: "quality",
    status: ok ? "pass" : bad,
    actual: ok ? SEMVER_TAG.required : 0,
    threshold,
    message: ok
      ? `tag ${tag} is a semantic version`
      : `${tag ? `tag ${tag} is not` : "the image was registered without a tag, so it has no"} semantic version; tag images like 1.4.2 or v1.4.2-rc.1${bad === "warn" ? " (warning only in this tier)" : ""}`,
  };
}

const req = (value: number) => ({ value, direction: "min" as const, overridable: false });
const max = (value: number, overridable = false) => ({ value, direction: "max" as const, overridable });

/**
 * The starting company layer for a new install. Admins edit it; teams and
 * projects can tighten it.
 */
export const RECOMMENDED_COMPANY_THRESHOLDS: ThresholdLayer = {
  [GATE_KEYS.signatureRequired]: req(1),
  [GATE_KEYS.sbomRequired]: req(1),
  [GATE_KEYS.baseImageAllowlisted]: req(1),
  [`${GATE_KEYS.provenanceRequired}@stage`]: req(1),
  [`${GATE_KEYS.provenanceRequired}@prod`]: req(1),
  // Dev-machine builds may reach dev and test only.
  [`${GATE_KEYS.ciBuildRequired}@stage`]: req(1),
  [`${GATE_KEYS.ciBuildRequired}@prod`]: req(1),
  [GATE_KEYS.fixableCritical]: max(0),
  [`${GATE_KEYS.vulnsCritical}@prod`]: max(0),
  [`${GATE_KEYS.fixableHigh}@prod`]: max(0, true),
  [`${GATE_KEYS.vulnsHigh}@stage`]: max(10, true),
  "quality.tests_failed": max(0),
  // Semantic version tags: a warning in dev and test, required from stage up.
  // Every tier: promotion moves one tag and digest from dev to prod, so the
  // version has to be there from the first environment.
  [GATE_KEYS.semverTag]: { value: SEMVER_TAG.required, direction: "min", overridable: false },
};

/** Picks the thresholds that apply to `tier`, preferring `key@tier` entries. */
export function thresholdsForTier(
  effective: Record<string, EffectiveThreshold>,
  tier: EnvironmentTier,
): Record<string, EffectiveThreshold> {
  const result: Record<string, EffectiveThreshold> = {};
  for (const [key, value] of Object.entries(effective)) {
    const at = key.lastIndexOf("@");
    if (at < 0) {
      if (!(key in result)) result[key] = value;
      continue;
    }
    const scoped = key.slice(at + 1);
    if (!(ENVIRONMENT_TIERS as readonly string[]).includes(scoped)) continue;
    if (scoped === tier) result[key.slice(0, at)] = value;
  }
  return result;
}

// --------------------------------------------------------- base image rules

/** Matches `*` within one path segment or tag, and nothing else. */
function glob(pattern: string, value: string): boolean {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`).test(value);
}

export const BaseImageRule = z.object({
  id: z.string(),
  /** Canonical name, for example docker.io/library/node or cgr.dev/chainguard/*. */
  repository: z.string().min(1),
  /** Tag globs, for example ["26", "26-*", "26.*"]. Empty means any tag. */
  tags: z.array(z.string().min(1)).default([]),
  /** Pinned digests; when set, the base digest must be one of them. */
  digests: z.array(Digest).default([]),
  /** Registry prefixes that mirror `repository`, for example registry.example.internal/dockerhub. */
  mirrors: z.array(z.string().min(1)).default([]),
  /** Tiers this rule admits. Empty means all. */
  tiers: z.array(EnvironmentTier).default([]),
  /** After this time the rule stops admitting images. */
  expiresAt: z.string().datetime().optional(),
});
export type BaseImageRule = z.infer<typeof BaseImageRule>;

export interface BaseImageMatch {
  allowed: boolean;
  ruleId?: string;
  reason: string;
}

function canonicalName(ref: ImageRef, rules: BaseImageRule[]): string[] {
  const name = `${ref.registry}/${ref.repository}`;
  const names = [name];
  for (const rule of rules) {
    for (const mirror of rule.mirrors) {
      const prefix = mirror.replace(/\/+$/, "");
      if (name.startsWith(`${prefix}/`)) {
        const canonical = parseImageRef(name.slice(prefix.length + 1));
        names.push(`${canonical.registry}/${canonical.repository}`);
      }
    }
  }
  return names;
}

export function matchBaseImage(
  base: { ref?: string; digest?: string },
  rules: BaseImageRule[],
  tier: EnvironmentTier,
  now: Date,
): BaseImageMatch {
  if (!base.ref) {
    return { allowed: false, reason: "base image unknown: set org.opencontainers.image.base.name when building" };
  }
  let ref: ImageRef;
  try {
    ref = parseImageRef(base.ref);
  } catch {
    return { allowed: false, reason: `base image reference ${base.ref} is not valid` };
  }
  const digest = base.digest ?? ref.digest;
  const names = canonicalName(ref, rules);
  let nearMiss: string | undefined;
  for (const rule of rules) {
    if (!names.some((name) => glob(rule.repository, name))) continue;
    if (rule.tiers.length > 0 && !rule.tiers.includes(tier)) {
      nearMiss ??= `rule ${rule.id} does not admit ${tier}`;
      continue;
    }
    if (rule.expiresAt && Date.parse(rule.expiresAt) <= now.getTime()) {
      nearMiss ??= `rule ${rule.id} expired ${rule.expiresAt}`;
      continue;
    }
    if (rule.tags.length > 0 && !(ref.tag && rule.tags.some((t) => glob(t, ref.tag!)))) {
      nearMiss ??= `tag ${ref.tag ?? "(none)"} is not approved for ${rule.repository}`;
      continue;
    }
    if (rule.digests.length > 0 && !(digest && rule.digests.includes(digest))) {
      nearMiss ??= `digest is not one of the pinned digests for ${rule.repository}`;
      continue;
    }
    return { allowed: true, ruleId: rule.id, reason: `approved by rule ${rule.id}` };
  }
  return { allowed: false, reason: nearMiss ?? `${names[0]} is not on the approved base image list` };
}

// -------------------------------------------------------------------- waivers

export const MAX_WAIVER_DAYS = 30;

export const Waiver = z.object({
  id: z.string(),
  /** The check being waived, for example security.vulns.critical or policy:no-root. */
  checkId: z.string().min(1),
  /** Limit the waiver to one image; absent means every image of the project. */
  imageDigest: Digest.optional(),
  tiers: z.array(EnvironmentTier).min(1),
  expiresAt: z.string().datetime(),
  status: z.enum(["requested", "approved", "rejected", "revoked"]),
});
export type Waiver = z.infer<typeof Waiver>;

/**
 * Checks that can never be waived for a tier. An unsigned image in prod has no
 * trustworthy identity, so no waiver can admit it.
 */
export const NON_WAIVABLE: Partial<Record<EnvironmentTier, readonly string[]>> = {
  prod: [GATE_KEYS.signatureRequired],
};

export function isWaivable(checkId: string, tiers: readonly EnvironmentTier[]): boolean {
  return !tiers.some((tier) => NON_WAIVABLE[tier]?.includes(checkId));
}

function activeWaiver(
  waivers: Waiver[],
  checkId: string,
  digest: string,
  tier: EnvironmentTier,
  now: Date,
): Waiver | undefined {
  if (!isWaivable(checkId, [tier])) return undefined;
  return waivers.find(
    (w) =>
      w.status === "approved" &&
      w.checkId === checkId &&
      w.tiers.includes(tier) &&
      (!w.imageDigest || w.imageDigest === digest) &&
      Date.parse(w.expiresAt) > now.getTime(),
  );
}

// ---------------------------------------------------------------- evaluation

/** `warn` reports a problem without blocking, for checks the org chose to only warn about. */
export const CheckStatus = z.enum(["pass", "fail", "waived", "warn"]);
export type CheckStatus = z.infer<typeof CheckStatus>;

export interface GateCheck {
  id: string;
  category: GateCategory;
  status: CheckStatus;
  message: string;
  actual?: number;
  threshold?: EffectiveThreshold;
  waiverId?: string;
}

export interface GateResult {
  tier: EnvironmentTier;
  digest: string;
  verdict: "pass" | "fail";
  checks: GateCheck[];
  /** Ids of failing checks that block promotion. */
  blocking: string[];
}

export interface GateInput {
  evidence: ImageEvidence;
  /** The tag the image was registered with (registry/repo:tag@sha256:...), for the semver check. */
  tag?: string;
  tier: EnvironmentTier;
  /** Effective thresholds from mergeThresholds, before tier selection. */
  thresholds: Record<string, EffectiveThreshold>;
  baseImageRules: BaseImageRule[];
  waivers?: Waiver[];
  now?: Date;
  /**
   * Runtime metrics observed in the tier below (see runtime.ts). Runtime
   * threshold keys read only from here, never from CI-attested metrics.
   */
  runtime?: RuntimeEvidence;
  /**
   * The upgrade policy's response to known compromised packages: block fails
   * the check, warn reports it without blocking. Absent leaves the check out.
   */
  compromised?: "block" | "warn";
}

/** OSV ids of malicious package advisories, from the OSSF malicious-packages feed. */
const MALICIOUS_ID = /^MAL-\d{4}-\d+$/;

/**
 * Findings for packages known to be malicious (OSV `MAL-` advisories, matched
 * on the finding id or any alias). These are versions published by an
 * attacker, not ordinary vulnerabilities, so no fixed version makes them safe
 * to keep.
 */
export function compromisedPackages(evidence: ImageEvidence): VulnerabilityFinding[] {
  return (evidence.vulnerabilities?.findings ?? []).filter((f) => [f.id, ...f.aliases].some((id) => MALICIOUS_ID.test(id)));
}

function compromisedCheck(evidence: ImageEvidence, mode: "block" | "warn"): GateCheck {
  const bad = mode === "block" ? "fail" : "warn";
  const id = GATE_KEYS.knownCompromised;
  if (!evidence.vulnerabilities) {
    return { id, category: "security", status: bad, message: "vulnerability scan did not run, so known compromised packages cannot be checked" };
  }
  const found = compromisedPackages(evidence);
  if (found.length === 0) {
    return { id, category: "security", status: "pass", actual: 0, message: "no known malicious package versions in the SBOM" };
  }
  const list = found
    .slice(0, 5)
    .map((f) => `${f.package}@${f.version} (${[f.id, ...f.aliases].find((x) => MALICIOUS_ID.test(x))})`)
    .join(", ");
  const more = found.length > 5 ? ` and ${found.length - 5} more` : "";
  const response = mode === "block" ? "the upgrade policy blocks promotion until it is replaced" : "the upgrade policy only warns";
  return { id, category: "security", status: bad, actual: found.length, message: `known malicious package versions: ${list}${more}; ${response}` };
}

function meets(actual: number, threshold: EffectiveThreshold): boolean {
  return threshold.direction === "min" ? actual >= threshold.value : actual <= threshold.value;
}

function categoryOf(key: string): GateCategory {
  const prefix = key.split(".")[0];
  return GateCategory.safeParse(prefix).success ? (prefix as GateCategory) : "quality";
}

/** in-toto predicate type of the attestation that carries test and quality metrics. */
export const METRICS_PREDICATE = "https://github.com/23brewert/agentic-launchpad/attestations/metrics/v1";

/** Tiers where a missing metric attestation only warns; the metric itself is still enforced when present. */
export const METRIC_EVIDENCE_WARN_TIERS: readonly EnvironmentTier[] = ["dev"];

/** Says exactly what to attach when a metric has no evidence. */
export function missingMetricMessage(key: string): string {
  return (
    `no evidence for ${key}: attach a cosign attestation with --type ${METRICS_PREDICATE} ` +
    `and a predicate like {"metrics":{"${key}":0}} to the image digest, then register the image again ` +
    `(see the ship-a-release skill, "Attach test results")`
  );
}

function describe(key: string, actual: number | undefined, threshold: EffectiveThreshold): string {
  if (actual === undefined) return missingMetricMessage(key);
  const op = threshold.direction === "min" ? ">=" : "<=";
  return `${key} is ${actual}, needs ${op} ${threshold.value} (set by ${threshold.setBy})`;
}

/** Evaluates one image against the gates of one tier. */
export function evaluateGate(input: GateInput): GateResult {
  const { evidence, tier } = input;
  const now = input.now ?? new Date();
  const thresholds = thresholdsForTier(input.thresholds, tier);
  const checks: GateCheck[] = [];
  const base = matchBaseImage(evidence.baseImage, input.baseImageRules, tier, now);
  const vulns = evidence.vulnerabilities;

  const booleanFacts: Record<string, { ok: boolean; message: string }> = {
    [GATE_KEYS.signatureRequired]: {
      ok: evidence.signature.verified,
      message: evidence.signature.verified
        ? `signed by ${evidence.signature.identity ?? "a trusted key"}`
        : `signature not verified${evidence.signature.error ? `: ${evidence.signature.error}` : ""}`,
    },
    [GATE_KEYS.provenanceRequired]: {
      ok: evidence.provenance.verified,
      message: evidence.provenance.verified
        ? `provenance from ${evidence.provenance.builderId ?? "a trusted builder"}`
        : `provenance not verified${evidence.provenance.error ? `: ${evidence.provenance.error}` : ""}`,
    },
    [GATE_KEYS.ciBuildRequired]: {
      ok: evidence.provenance.verified && evidence.provenance.origin === "ci",
      message:
        evidence.provenance.verified && evidence.provenance.origin === "ci"
          ? "built in CI"
          : `build origin is ${evidence.provenance.verified ? evidence.provenance.origin : "unverified"}; this tier needs a CI build`,
    },
    [GATE_KEYS.sbomRequired]: {
      ok: evidence.sbom.present,
      message: evidence.sbom.present
        ? `SBOM ${evidence.sbom.format ?? ""} with ${evidence.sbom.components ?? "unknown"} components`.replace("  ", " ")
        : "no SBOM attached or generated",
    },
    [GATE_KEYS.baseImageAllowlisted]: { ok: base.allowed, message: base.reason },
  };

  const vulnFacts: Record<string, number | undefined> = {
    [GATE_KEYS.vulnsCritical]: vulns?.counts.critical,
    [GATE_KEYS.vulnsHigh]: vulns?.counts.high,
    [GATE_KEYS.vulnsMedium]: vulns?.counts.medium,
    [GATE_KEYS.fixableCritical]: vulns?.fixable.critical,
    [GATE_KEYS.fixableHigh]: vulns?.fixable.high,
  };

  for (const key of Object.keys(thresholds).sort()) {
    const threshold = thresholds[key]!;
    if (key === GATE_KEYS.semverTag) {
      const check = semverCheck(input.tag, threshold);
      if (check) checks.push(check);
      continue;
    }
    if (key in booleanFacts) {
      const fact = booleanFacts[key]!;
      // A boolean requirement is on when its threshold is 1 or more.
      if (threshold.direction === "min" && threshold.value <= 0) continue;
      checks.push({
        id: key,
        category: "security",
        status: fact.ok ? "pass" : "fail",
        actual: fact.ok ? 1 : 0,
        threshold,
        message: fact.message,
      });
      continue;
    }
    const runtimeKey = isRuntimeGateKey(key);
    const actual = runtimeKey
      ? input.runtime?.metrics[key]
      : key in vulnFacts
        ? vulnFacts[key]
        : evidence.metrics[key];
    const ok = actual !== undefined && meets(actual, threshold);
    let message = describe(key, actual, threshold);
    if (actual === undefined && key in vulnFacts) message = `vulnerability scan did not run, so ${key} cannot be checked`;
    if (actual === undefined && runtimeKey) {
      message = `no runtime evidence for ${key}: ${input.runtime?.reason ?? "runtime monitoring was not consulted"}`;
    } else if (runtimeKey && input.runtime?.from) {
      message = `${message}, observed in ${input.runtime.from}`;
    }
    // A missing metric attestation only warns in dev so a first build can land
    // there; from test up the evidence is required.
    const warnOnly = actual === undefined && !runtimeKey && !(key in vulnFacts) && METRIC_EVIDENCE_WARN_TIERS.includes(tier);
    if (actual === undefined && !runtimeKey && !(key in vulnFacts) && !evidence.signature.verified) {
      message = `${message}. The image's signature did not verify, so attestations from the same signer were not trusted either: fix ${GATE_KEYS.signatureRequired} first`;
    }
    if (warnOnly) message = `${message}; warning only in ${tier}, required from the next environment`;
    checks.push({
      id: key,
      category: categoryOf(key),
      status: ok ? "pass" : warnOnly ? "warn" : "fail",
      ...(actual !== undefined && { actual }),
      threshold,
      message,
    });
  }

  for (const rule of evidence.policy) {
    checks.push({
      id: `policy:${rule.id}`,
      category: rule.category,
      status: rule.passed ? "pass" : "fail",
      message: rule.message ?? (rule.passed ? "policy passed" : "policy failed"),
    });
  }

  if (input.compromised) checks.push(compromisedCheck(evidence, input.compromised));

  for (const check of checks) {
    if (check.status !== "fail") continue;
    const waiver = activeWaiver(input.waivers ?? [], check.id, evidence.digest, tier, now);
    if (waiver) {
      check.status = "waived";
      check.waiverId = waiver.id;
      check.message = `${check.message} (waived until ${waiver.expiresAt})`;
    }
  }

  const blocking = checks.filter((c) => c.status === "fail").map((c) => c.id);
  return { tier, digest: evidence.digest, verdict: blocking.length === 0 ? "pass" : "fail", checks, blocking };
}

// ------------------------------------------------------------- API inputs

export const BaseImageRuleInput = z.object({
  repository: z
    .string()
    .min(3)
    .max(255)
    .regex(/^[a-z0-9.*:-]+(\/[a-z0-9._*-]+)+$/, "registry/path, for example docker.io/library/node"),
  tags: z.array(z.string().min(1).max(128).regex(/^[\w.*-]+$/)).max(100).default([]),
  digests: z.array(Digest).max(100).default([]),
  mirrors: z.array(z.string().min(3).max(255).regex(/^[a-z0-9.:-]+(\/[a-z0-9._-]+)*\/?$/)).max(20).default([]),
  tiers: z.array(EnvironmentTier).default([]),
  expiresAt: z.string().datetime().nullish(),
  note: z.string().max(500).nullish(),
});
export type BaseImageRuleInput = z.infer<typeof BaseImageRuleInput>;

export const RegisterImageInput = z.object({ ref: VersionedImageRef });
export type RegisterImageInput = z.infer<typeof RegisterImageInput>;

/** `to` is a level (stage) or, since configurable environments, the project's environment name (uat). */
export const PromotionInput = z.object({ imageId: z.string().uuid(), to: EnvironmentRef });
export type PromotionInput = z.infer<typeof PromotionInput>;

export const WaiverRequestInput = z
  .object({
    checkId: z.string().min(1).max(200),
    imageDigest: Digest.optional(),
    tiers: z.array(EnvironmentTier).min(1),
    reason: z.string().min(10).max(2000),
    expiresAt: z.string().datetime(),
  })
  .refine((w) => isWaivable(w.checkId, w.tiers), {
    message: "this check cannot be waived for the requested tiers",
    path: ["checkId"],
  });
export type WaiverRequestInput = z.infer<typeof WaiverRequestInput>;

/** Rejects waivers that are already expired or run past MAX_WAIVER_DAYS. */
export function waiverWindowError(expiresAt: string, now: Date): string | undefined {
  const end = Date.parse(expiresAt);
  if (end <= now.getTime()) return "expiresAt must be in the future";
  if (end - now.getTime() > MAX_WAIVER_DAYS * 86_400_000) return `waivers last at most ${MAX_WAIVER_DAYS} days`;
  return undefined;
}

export const WaiverDecisionInput = z.object({ note: z.string().max(2000).optional() });

/** Threshold keys: category.name, optionally scoped to one tier with @tier. */
export const ThresholdKey = z
  .string()
  .max(120)
  .regex(
    /^(quality|security|reliability)\.[a-z0-9_]+(\.[a-z0-9_]+)*(@(dev|test|stage|prod))?$/,
    "category.name or category.name@tier, for example security.vulns.high@prod",
  );

export const ThresholdLayerInput = z.object({
  layer: z.record(ThresholdKey, ThresholdSetting).refine((l) => Object.keys(l).length <= 200, "at most 200 thresholds"),
});
export type ThresholdLayerInput = z.infer<typeof ThresholdLayerInput>;
