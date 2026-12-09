import { describe, expect, it } from "vitest";
import { specWarnings } from "./advice.js";
import { parseSpec } from "./spec.js";

function warnings(text: string) {
  const result = parseSpec("apiVersion: launchpad/v1alpha1\nkind: App\nmetadata: { name: shop }\n" + text);
  if (!result.ok) throw new Error(JSON.stringify(result.issues));
  return specWarnings(result.spec);
}

describe("specWarnings", () => {
  it("warns when nothing is exposed", () => {
    expect(warnings("services:\n  - { name: api, image: x, port: 80 }\n").map((w) => w.rule)).toEqual(["config.exposed"]);
  });

  it("catches the usual service-to-service URL mistakes", () => {
    const found = warnings(`services:
  - name: web
    image: x
    port: 8080
    ingress: {}
    env:
      A: http://localhost:9000
      B: http://api:9000/v1
      C: http://backend
      D: http://api
      E: https://partner.example.com
  - { name: api, image: y, port: 9000 }
`);
    expect(found.map((w) => w.path)).toEqual(["services[0].env.A", "services[0].env.B", "services[0].env.C"]);
    expect(found[1]!.fix).toMatch(/http:\/\/api .*LAUNCHPAD_API_URL/);
    expect(found[2]!.fix).toMatch(/Use one of: web, api/);
  });
});
