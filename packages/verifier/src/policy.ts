import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { GateCategory, type ImageEvidence } from "@launchpad/core";
import { parseAllDocuments } from "yaml";
import type { VerifierConfig } from "./config.js";
import { type CommandRunner, errorSummary } from "./runner.js";
import type { SbomPackage } from "./sbom-packages.js";

/** Platform policy results are named kyverno/<policy>; CI attestations may not use this prefix. */
export const PLATFORM_POLICY_PREFIX = "kyverno/";
/** Annotation on a ValidatingPolicy that picks the gate category; security when absent. */
export const CATEGORY_ANNOTATION = "gates.launchpad/category";
export const SUBJECT_API_VERSION = "launchpad/v1alpha1";
export const SUBJECT_KIND = "ImageGateSubject";

type PolicyResult = ImageEvidence["policy"][number];

export interface SubjectContext {
  project?: { slug: string; repoUrl: string };
}

/**
 * The JSON document Kyverno policies see. Everything in it is a verified fact
 * or comes from the platform; nothing is taken from the app's own claims
 * except what CI signed.
 */
export function buildGateSubject(
  ref: string,
  evidence: Omit<ImageEvidence, "policy" | "metrics">,
  packages: SbomPackage[],
  context: SubjectContext = {},
) {
  return {
    apiVersion: SUBJECT_API_VERSION,
    kind: SUBJECT_KIND,
    ...(context.project && { project: context.project }),
    image: {
      ref,
      digest: evidence.digest,
      config: evidence.config ?? null,
      baseImage: evidence.baseImage,
    },
    signature: evidence.signature,
    provenance: evidence.provenance,
    sbom: { ...evidence.sbom, packages },
    vulnerabilities: evidence.vulnerabilities
      ? { scanner: evidence.vulnerabilities.scanner, counts: evidence.vulnerabilities.counts, fixable: evidence.vulnerabilities.fixable }
      : null,
  };
}
export type GateSubject = ReturnType<typeof buildGateSubject>;

async function policyFiles(dirs: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  for (const dir of dirs) {
    const entries = await readdir(dir, { withFileTypes: true, recursive: true });
    for (const e of entries) {
      if (e.isFile() && [".yaml", ".yml"].includes(extname(e.name))) files.push(join(e.parentPath, e.name));
    }
  }
  return files.sort();
}

/** Reads each policy's gate category from its annotations. */
export async function policyCategories(dirs: readonly string[]): Promise<Map<string, GateCategory>> {
  const categories = new Map<string, GateCategory>();
  for (const file of await policyFiles(dirs)) {
    for (const doc of parseAllDocuments(await readFile(file, "utf8"))) {
      const obj = doc.toJS() as { metadata?: { name?: string; annotations?: Record<string, string> } } | null;
      const name = obj?.metadata?.name;
      if (!name) continue;
      const parsed = GateCategory.safeParse(obj.metadata?.annotations?.[CATEGORY_ANNOTATION]);
      categories.set(name, parsed.success ? parsed.data : "security");
    }
  }
  return categories;
}

interface ReportResult {
  policy?: string;
  rule?: string;
  result?: "pass" | "fail" | "warn" | "error" | "skip";
  message?: string;
}

/**
 * Turns a Kyverno policy report into one result per policy. A policy fails if
 * any of its rules failed or errored; warnings and skips do not block.
 */
export function parseKyvernoReport(stdout: string, categories: Map<string, GateCategory>): PolicyResult[] | undefined {
  const start = stdout.indexOf("{");
  if (start < 0) return undefined;
  let report: { results?: ReportResult[] };
  try {
    report = JSON.parse(stdout.slice(start)) as { results?: ReportResult[] };
  } catch {
    return undefined;
  }
  const byPolicy = new Map<string, { passed: boolean; messages: string[] }>();
  for (const r of report.results ?? []) {
    if (!r.policy || r.result === "skip") continue;
    const entry = byPolicy.get(r.policy) ?? { passed: true, messages: [] };
    if (r.result === "fail" || r.result === "error") {
      entry.passed = false;
      if (r.message) entry.messages.push(r.result === "error" ? `error: ${r.message}` : r.message);
    }
    byPolicy.set(r.policy, entry);
  }
  return [...byPolicy.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([policy, { passed, messages }]) => ({
      id: `${PLATFORM_POLICY_PREFIX}${policy}`,
      category: categories.get(policy) ?? "security",
      passed,
      ...(messages.length ? { message: [...new Set(messages)].join("; ") } : {}),
    }));
}

const engineFailure = (message: string): PolicyResult[] => [
  { id: `${PLATFORM_POLICY_PREFIX}engine`, category: "security", passed: false, message },
];

/**
 * Runs the org's Kyverno ValidatingPolicies (evaluation mode JSON) against
 * the gate subject. When the engine cannot run, a failing kyverno/engine
 * result is returned so the gate fails closed.
 */
export async function runPlatformPolicies(
  runner: CommandRunner,
  config: VerifierConfig,
  subject: GateSubject,
): Promise<PolicyResult[]> {
  const dirs = config.policies.dirs;
  if (dirs.length === 0) return [];
  let categories: Map<string, GateCategory>;
  try {
    categories = await policyCategories(dirs);
  } catch (error) {
    return engineFailure(`policies could not be read: ${(error as Error).message}`);
  }
  if (categories.size === 0) return [];
  const dir = await mkdtemp(join(tmpdir(), "launchpad-subject-"));
  try {
    const file = join(dir, "subject.json");
    await writeFile(file, JSON.stringify(subject), { mode: 0o600 });
    const result = await runner.run(
      config.tools.kyverno,
      ["apply", ...dirs, "--json", file, "--policy-report", "--output-format", "json", "--remove-color"],
      { timeoutMs: config.timeouts.verifyMs, env: config.env },
    );
    // Kyverno exits 1 when a policy fails; the report is still complete.
    const parsed = result.exitCode <= 1 ? parseKyvernoReport(result.stdout, categories) : undefined;
    return parsed ?? engineFailure(errorSummary("kyverno", result));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
