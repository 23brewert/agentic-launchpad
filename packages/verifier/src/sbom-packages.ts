/** A package from the SBOM, as platform policies see it. */
export interface SbomPackage {
  name: string;
  version?: string;
  purl?: string;
  licenses: string[];
}

/** Keeps the subject small enough for any policy engine. */
export const MAX_PACKAGES = 10_000;

interface CdxLicense {
  license?: { id?: string; name?: string };
  expression?: string;
}
interface CdxComponent {
  name?: string;
  version?: string;
  purl?: string;
  licenses?: CdxLicense[];
  components?: CdxComponent[];
}
interface SpdxPackage {
  name?: string;
  versionInfo?: string;
  licenseConcluded?: string;
  licenseDeclared?: string;
  externalRefs?: { referenceType?: string; referenceLocator?: string }[];
}

function cdxLicenses(licenses: CdxLicense[] | undefined): string[] {
  return (licenses ?? []).map((l) => l.expression ?? l.license?.id ?? l.license?.name ?? "").filter(Boolean);
}

function spdxLicense(value: string | undefined): string[] {
  return value && value !== "NOASSERTION" && value !== "NONE" ? [value] : [];
}

/** Flattens a CycloneDX or SPDX JSON document into name, version, purl and licenses. */
export function packagesFromSbom(document: string | undefined): SbomPackage[] {
  if (!document) return [];
  let doc: { bomFormat?: string; components?: CdxComponent[]; spdxVersion?: string; packages?: SpdxPackage[] };
  try {
    doc = JSON.parse(document);
  } catch {
    return [];
  }
  const out: SbomPackage[] = [];
  const push = (p: SbomPackage) => {
    if (out.length < MAX_PACKAGES && p.name) out.push(p);
  };
  if (doc.bomFormat === "CycloneDX") {
    const walk = (components: CdxComponent[] | undefined) => {
      for (const c of components ?? []) {
        push({
          name: c.name ?? "",
          ...(c.version && { version: c.version }),
          ...(c.purl && { purl: c.purl }),
          licenses: cdxLicenses(c.licenses),
        });
        walk(c.components);
      }
    };
    walk(doc.components);
  } else if (typeof doc.spdxVersion === "string") {
    for (const p of doc.packages ?? []) {
      const purl = p.externalRefs?.find((r) => r.referenceType === "purl")?.referenceLocator;
      const licenses = [...new Set([...spdxLicense(p.licenseConcluded), ...spdxLicense(p.licenseDeclared)])];
      push({ name: p.name ?? "", ...(p.versionInfo && { version: p.versionInfo }), ...(purl && { purl }), licenses });
    }
  }
  return out;
}
