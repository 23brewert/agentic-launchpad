import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { specFields } from "./field-reference.js";
import { CONFIG_EXAMPLES, configReference, configReferencePage } from "./reference.js";
import { HealthCheck, Ingress, LaunchpadSpec, parseSpec, Service } from "./spec.js";

describe("config reference", () => {
  it("ships the example files verbatim, and each one is valid", () => {
    for (const example of CONFIG_EXAMPLES) {
      expect(example.yaml).toBe(readFileSync(new URL(`../examples/${example.name}.launchpad.yaml`, import.meta.url), "utf8"));
      const parsed = parseSpec(example.yaml);
      expect(parsed.ok ? [] : parsed.issues).toEqual([]);
    }
  });

  it("documents every field of the schema", () => {
    const { reference } = configReference();
    const fields = [
      ...Object.keys(LaunchpadSpec.shape),
      ...Object.keys(Service.shape),
      ...Object.keys(Ingress.shape),
      ...Object.keys(HealthCheck.shape),
    ];
    for (const field of fields) expect(reference, field).toContain(`\`${field}`);
  });

  it("describes every field, at every depth, from the schema", () => {
    const fields = specFields();
    expect(fields.length).toBeGreaterThan(40);
    expect(fields.filter((f) => !f.description).map((f) => f.path)).toEqual([]);
    for (const path of ["services[].ingress.host", "services[].resources.cpu", "dependencies[].kind", "secrets[].key", "inputs[].tiers", "egress[].ports"]) {
      expect(fields.map((f) => f.path)).toContain(path);
    }
    const { reference } = configReference();
    for (const f of fields) expect(reference, f.path).toContain(`\`${f.name}\``);
    expect(reference).toContain("Set by the platform, not in this file");
  });

  it("keeps docs/launchpad-yaml.md equal to the generated page", () => {
    const file = new URL("../../../docs/launchpad-yaml.md", import.meta.url);
    if (process.env.UPDATE_REFERENCE === "1") writeFileSync(file, configReferencePage());
    expect(readFileSync(file, "utf8"), "run pnpm --filter @launchpad/deploy docs:reference").toBe(configReferencePage());
  });

  it("includes a JSON Schema agents can validate against", () => {
    const schema = configReference().jsonSchema as { properties: Record<string, unknown>; required: string[] };
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(["services", "dependencies", "egress"]));
    expect(schema.required).toEqual(expect.arrayContaining(["apiVersion", "kind", "metadata", "services"]));
  });
});
