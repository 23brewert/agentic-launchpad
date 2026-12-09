import type { TrustPolicy, VerifierConfig } from "./config.js";
import { type CommandResult, type CommandRunner, errorSummary } from "./runner.js";

/** An in-toto statement decoded from a DSSE envelope. */
export interface Statement {
  _type?: string;
  predicateType: string;
  subject?: { name?: string; digest?: Record<string, string> }[];
  predicate: unknown;
}

/** A trusted signer in words, for messages that say what would have verified. */
export function describeTrust(policy: TrustPolicy): string {
  if (policy.kind === "key") return `key ${policy.key}`;
  const issuer = policy.issuer ?? (policy.issuerRegexp ? `issuer matching ${policy.issuerRegexp}` : "any issuer");
  return `keyless identity matching ${policy.identityRegexp} from ${issuer}`;
}

export function trustArgs(policy: TrustPolicy): string[] {
  if (policy.kind === "key") return ["--key", policy.key];
  const args = ["--certificate-identity-regexp", policy.identityRegexp];
  if (policy.issuer) args.push("--certificate-oidc-issuer", policy.issuer);
  else args.push("--certificate-oidc-issuer-regexp", policy.issuerRegexp ?? ".*");
  return args;
}

/**
 * Splits tool output that holds one JSON document per line (cosign prints one
 * envelope per verified attestation) or a single JSON value.
 */
export function parseJsonLines(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const whole: unknown = JSON.parse(trimmed);
    return Array.isArray(whole) ? whole : [whole];
  } catch {
    return trimmed
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{") || line.startsWith("["))
      .flatMap((line) => {
        const value: unknown = JSON.parse(line);
        return Array.isArray(value) ? value : [value];
      });
  }
}

/** Decodes the in-toto statements from `cosign verify-attestation` output. */
export function decodeAttestations(stdout: string): Statement[] {
  const statements: Statement[] = [];
  for (const item of parseJsonLines(stdout)) {
    const envelope = item as { payload?: string; payloadType?: string; dsseEnvelope?: { payload?: string } };
    const payload = envelope.payload ?? envelope.dsseEnvelope?.payload;
    if (typeof payload !== "string") continue;
    const decoded = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as Statement;
    if (decoded && typeof decoded.predicateType === "string") statements.push(decoded);
  }
  return statements;
}

/** True when the statement names `digest` as one of its subjects (or names none). */
export function coversDigest(statement: Statement, digest: string): boolean {
  if (!statement.subject || statement.subject.length === 0) return true;
  const hex = digest.replace(/^sha256:/, "");
  return statement.subject.some((s) => s.digest?.sha256 === hex);
}

export interface CosignAttempt {
  ok: boolean;
  result: CommandResult;
  policy?: TrustPolicy;
  error?: string;
}

/**
 * Runs a cosign verify subcommand once per trust policy and returns the first
 * success, or the last failure.
 */
export async function cosignWithTrust(
  runner: CommandRunner,
  config: VerifierConfig,
  subcommand: "verify" | "verify-attestation",
  ref: string,
  extra: readonly string[] = [],
): Promise<CosignAttempt> {
  let last: CosignAttempt | undefined;
  for (const policy of config.trust) {
    const result = await runner.run(
      config.tools.cosign,
      [subcommand, ...trustArgs(policy), ...extra, "--output", "json", ref],
      { timeoutMs: config.timeouts.verifyMs, env: config.env },
    );
    if (result.exitCode === 0) return { ok: true, result, policy };
    last = { ok: false, result, policy, error: errorSummary("cosign", result) };
  }
  return last!;
}
