import { describe, expect, it } from "vitest";
import { nextTier } from "./environments.js";

describe("nextTier", () => {
  it("walks dev to prod in order", () => {
    expect(nextTier("dev")).toBe("test");
    expect(nextTier("test")).toBe("stage");
    expect(nextTier("stage")).toBe("prod");
    expect(nextTier("prod")).toBeUndefined();
  });
});

import {
  DEFAULT_ENVIRONMENT_CATALOG,
  EnvironmentCatalog,
  chooseEnvironments,
  nextEnvironment,
  nextTierIn,
  orderEnvironments,
  previousEnvironment,
  previousTierIn,
  resolveEnvironment,
} from "./environments.js";

const catalog = EnvironmentCatalog.parse({
  environments: [
    { name: "dev", label: "Dev", tier: "dev" },
    { name: "qa", label: "QA", tier: "test" },
    { name: "sit", label: "SIT", tier: "test", default: false },
    { name: "uat", label: "UAT", tier: "stage" },
    { name: "prod", label: "Prod", tier: "prod" },
    { name: "prod-eu", label: "Prod EU", tier: "prod", default: false },
  ],
});

describe("project environments", () => {
  it("level helpers skip levels the project does not have", () => {
    expect(nextTierIn(["dev", "prod"], "dev")).toBe("prod");
    expect(previousTierIn(["dev", "prod"], "prod")).toBe("dev");
  });

  it("new projects get the defaults in the company's order; any subset may be chosen", () => {
    expect(chooseEnvironments(DEFAULT_ENVIRONMENT_CATALOG)).toMatchObject({
      ok: true,
      environments: [
        { name: "dev" },
        { name: "test" },
        { name: "stage" },
        { name: "prod" },
      ],
    });
    const chosen = chooseEnvironments(catalog, [
      "prod-eu",
      "sit",
      "qa",
      "prod",
    ]);
    expect(chosen).toEqual({
      ok: true,
      environments: [
        { name: "qa", tier: "test", position: 1 },
        { name: "sit", tier: "test", position: 2 },
        { name: "prod", tier: "prod", position: 4 },
        { name: "prod-eu", tier: "prod", position: 5 },
      ],
    });
  });

  it("refuses unknown names and empty choices", () => {
    expect(chooseEnvironments(catalog, ["perf"])).toMatchObject({
      ok: false,
      message: expect.stringContaining("unknown environment perf"),
    });
    expect(chooseEnvironments(catalog, [])).toMatchObject({ ok: false });
  });

  it("the catalog refuses duplicates, no defaults, a level name on another level and levels going backwards", () => {
    const env = (name: string, tier: string, d = true) => ({
      name,
      label: name,
      tier,
      default: d,
    });
    expect(
      EnvironmentCatalog.safeParse({
        environments: [env("a", "dev"), env("a", "test")],
      }).success,
    ).toBe(false);
    expect(
      EnvironmentCatalog.safeParse({ environments: [env("a", "dev", false)] })
        .success,
    ).toBe(false);
    expect(
      EnvironmentCatalog.safeParse({
        environments: [env("a", "test"), env("b", "test")],
      }).success,
    ).toBe(true);
    expect(
      EnvironmentCatalog.safeParse({ environments: [env("prod", "stage")] })
        .success,
    ).toBe(false);
    expect(
      EnvironmentCatalog.safeParse({ environments: [env("Bad Name", "dev")] })
        .success,
    ).toBe(false);
    expect(
      EnvironmentCatalog.safeParse({
        environments: [env("uat", "stage"), env("qa", "test")],
      }).success,
    ).toBe(false);
  });

  it("orders, steps and resolves by environment", () => {
    const envs = [
      { tier: "prod" as const, name: "prod", position: 4 },
      { tier: "test" as const, name: "sit", position: 2 },
      { tier: "test" as const, name: "qa", position: 1 },
      { tier: "dev" as const, name: null },
    ];
    expect(orderEnvironments(envs).map((e) => e.name ?? e.tier)).toEqual([
      "dev",
      "qa",
      "sit",
      "prod",
    ]);
    expect(nextEnvironment(envs)?.tier).toBe("dev");
    expect(nextEnvironment(envs, "dev")?.name).toBe("qa");
    expect(nextEnvironment(envs, "qa")?.name).toBe("sit");
    expect(nextEnvironment(envs, "prod")).toBeUndefined();
    expect(nextEnvironment(envs, "stage")?.name).toBe("prod");
    expect(previousEnvironment(envs, "prod")?.name).toBe("sit");
    expect(previousEnvironment(envs, "dev")).toBeUndefined();
    expect(resolveEnvironment(envs, "sit")?.tier).toBe("test");
    expect(resolveEnvironment(envs, "dev")?.tier).toBe("dev");
    expect(resolveEnvironment(envs, "prod")?.name).toBe("prod");
    // Two environments on test: the level alone is ambiguous.
    expect(resolveEnvironment(envs, "test")).toBeUndefined();
    expect(resolveEnvironment(envs, "stage")).toBeUndefined();
  });
});
