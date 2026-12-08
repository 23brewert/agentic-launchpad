/* eslint-disable @typescript-eslint/no-explicit-any -- tests read deep into untyped Kubernetes objects */
import { describe, expect, it } from "vitest";
import type { RenderContext } from "./context.js";
import { RenderError } from "./context.js";
import { renderEnvironment } from "./render.js";
import { inputsFor, parseSpec } from "./spec.js";

const YAML = `
apiVersion: launchpad/v1alpha1
kind: App
metadata: { name: shop }
services:
  - name: api
    image: ghcr.io/example/shop-api
    port: 8080
    inputEnv:
      PARTNER_ACCOUNT: partner-account
      FEATURE_URL: feature-url
inputs:
  - name: partner-account
    description: Account id the payment partner gave this environment
    example: acct_123
  - name: feature-url
    description: Feature flag service for stage and prod
    tiers: [stage, prod]
`;

function spec(text = YAML) {
  const parsed = parseSpec(text);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.spec;
}

const ctx = (tier: RenderContext["tier"], inputs?: Record<string, string>): RenderContext => ({
  project: "shop",
  tier,
  team: "web",
  costCenter: "CC-1",
  images: { api: `ghcr.io/example/shop-api@sha256:${"b".repeat(64)}` },
  baseDomain: "apps.example.internal",
  ...(inputs ? { inputs } : {}),
});

describe("inputs", () => {
  it("lists the inputs each tier needs", () => {
    expect(inputsFor(spec(), "dev").map((i) => i.name)).toEqual(["partner-account"]);
    expect(inputsFor(spec(), "prod").map((i) => i.name)).toEqual(["partner-account", "feature-url"]);
  });

  it("renders input values as env and leaves out inputs a tier does not need", () => {
    const out = renderEnvironment(spec(), ctx("dev", { "partner-account": "acct_9" }));
    const deploy = out.objects.find((o) => o.kind === "Deployment") as any;
    const env = deploy.spec.template.spec.containers[0].env as { name: string; value?: string }[];
    expect(env.find((e) => e.name === "PARTNER_ACCOUNT")?.value).toBe("acct_9");
    expect(env.some((e) => e.name === "FEATURE_URL")).toBe(false);
  });

  it("refuses to render without a needed value", () => {
    expect(() => renderEnvironment(spec(), ctx("prod", { "partner-account": "acct_9" }))).toThrow(RenderError);
  });

  it("rejects undeclared inputs and credential names", () => {
    const bad = parseSpec(YAML.replace("FEATURE_URL: feature-url", "API_TOKEN: nope"));
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      const messages = bad.issues.map((i) => i.message).join(" | ");
      expect(messages).toMatch(/"nope" is not declared under inputs/);
      expect(messages).toMatch(/API_TOKEN looks like a credential/);
    }
  });
});
