import { type ImageEvidence, SEVERITIES, type Severity, type VulnerabilityFinding } from "@launchpad/core";

type Vulnerabilities = NonNullable<ImageEvidence["vulnerabilities"]>;
type Counts = Vulnerabilities["counts"];

export function normalizeSeverity(value: string | undefined): Severity {
  const v = (value ?? "").toLowerCase();
  if (v === "negligible") return "low";
  return (SEVERITIES as readonly string[]).includes(v) ? (v as Severity) : "unknown";
}

function zero(): Counts {
  return { critical: 0, high: 0, medium: 0, low: 0, unknown: 0 };
}

/** Dedupes findings by id, package and version, then counts them. */
export function summarize(scanner: string, raw: VulnerabilityFinding[]): Vulnerabilities {
  const seen = new Map<string, VulnerabilityFinding>();
  for (const f of raw) {
    const key = `${f.id}|${f.package}|${f.version}`;
    if (!seen.has(key)) seen.set(key, f);
  }
  const findings = [...seen.values()];
  const counts = zero();
  const fixable = zero();
  for (const f of findings) {
    counts[f.severity] += 1;
    if (f.fixedIn) fixable[f.severity] += 1;
  }
  return { scanner, counts, fixable, findings };
}

interface TrivyReport {
  Results?: {
    Vulnerabilities?: {
      VulnerabilityID: string;
      VendorIDs?: string[];
      PkgName: string;
      InstalledVersion?: string;
      FixedVersion?: string;
      Severity?: string;
    }[];
  }[];
}

/** Reads `trivy sbom --format json`. */
export function parseTrivy(stdout: string): Vulnerabilities {
  const report = JSON.parse(stdout) as TrivyReport;
  const findings: VulnerabilityFinding[] = [];
  for (const result of report.Results ?? []) {
    for (const v of result.Vulnerabilities ?? []) {
      findings.push({
        id: v.VulnerabilityID,
        aliases: (v.VendorIDs ?? []).filter((id) => id !== v.VulnerabilityID),
        severity: normalizeSeverity(v.Severity),
        package: v.PkgName,
        version: v.InstalledVersion ?? "",
        ...(v.FixedVersion && { fixedIn: v.FixedVersion }),
      });
    }
  }
  return summarize("trivy", findings);
}

interface GrypeReport {
  matches?: {
    vulnerability: { id: string; severity?: string; fix?: { versions?: string[]; state?: string } };
    relatedVulnerabilities?: { id: string }[];
    artifact: { name: string; version?: string };
  }[];
}

/** Reads `grype sbom:<file> -o json`. */
export function parseGrype(stdout: string): Vulnerabilities {
  const report = JSON.parse(stdout) as GrypeReport;
  const findings: VulnerabilityFinding[] = (report.matches ?? []).map((m) => {
    const fixedIn = m.vulnerability.fix?.state === "fixed" ? m.vulnerability.fix.versions?.[0] : undefined;
    return {
      id: m.vulnerability.id,
      aliases: [...new Set((m.relatedVulnerabilities ?? []).map((r) => r.id))].filter((id) => id !== m.vulnerability.id),
      severity: normalizeSeverity(m.vulnerability.severity),
      package: m.artifact.name,
      version: m.artifact.version ?? "",
      ...(fixedIn && { fixedIn }),
    };
  });
  return summarize("grype", findings);
}
