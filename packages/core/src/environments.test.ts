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
  nextTierIn,
  previousTierIn,
  resolveEnvironment,
} from "./environments.js";

const catalog = EnvironmentCatalog.parse({
  environments: [
    { name: "dev", label: "Dev", tier: "dev" },
    { name: "qa", label: "QA", tier: "test", default: false },
    { name: "uat", label: "UAT", tier: "stage" },
    { name: "prod", label: "Prod", tier: "prod" },
  ],
});

describe("project environments", () => {
  it("promotion skips levels the project does not have", () => {
    expect(nextTierIn(["dev", "prod"])).toBe("dev");
    expect(nextTierIn(["dev", "prod"], "dev")).toBe("prod");
    expect(nextTierIn(["prod", "test"], "test")).toBe("prod");
    expect(nextTierIn(["dev", "prod"], "prod")).toBeUndefined();
    expect(nextTierIn(["stage", "prod"])).toBe("stage");
  });

  it("the runtime soak is observed in the previous level the project has", () => {
    expect(previousTierIn(["dev", "prod"], "prod")).toBe("dev");
    expect(previousTierIn(["dev", "test", "stage", "prod"], "prod")).toBe("stage");
    expect(previousTierIn(["stage", "prod"], "stage")).toBeUndefined();
  });

  it("new projects get the defaults, in promotion order", () => {
    expect(chooseEnvironments(DEFAULT_ENVIRONMENT_CATALOG)).toEqual({
      ok: true,
      environments: [
        { name: "dev", tier: "dev" },
        { name: "test", tier: "test" },
        { name: "stage", tier: "stage" },
        { name: "prod", tier: "prod" },
      ],
    });
    expect(chooseEnvironments(catalog, ["prod", "qa"])).toEqual({
      ok: true,
      environments: [
        { name: "qa", tier: "test" },
        { name: "prod", tier: "prod" },
      ],
    });
  });

  it("refuses unknown names, empty choices and two environments on one level", () => {
    expect(chooseEnvironments(catalog, ["perf"])).toMatchObject({ ok: false, message: expect.stringContaining("unknown environment perf") });
    expect(chooseEnvironments(catalog, [])).toMatchObject({ ok: false });
    const two = EnvironmentCatalog.parse({
      environments: [...catalog.environments, { name: "sit", label: "SIT", tier: "test", default: false }],
    });
    expect(chooseEnvironments(two, ["qa", "sit"])).toMatchObject({ ok: false, message: expect.stringContaining("test level") });
  });

  it("the catalog refuses duplicates, no defaults, two defaults on a level and a level name on another level", () => {
    const env = (name: string, tier: string, d = true) => ({ name, label: name, tier, default: d });
    expect(EnvironmentCatalog.safeParse({ environments: [env("a", "dev"), env("a", "test")] }).success).toBe(false);
    expect(EnvironmentCatalog.safeParse({ environments: [env("a", "dev", false)] }).success).toBe(false);
    expect(EnvironmentCatalog.safeParse({ environments: [env("a", "test"), env("b", "test")] }).success).toBe(false);
    expect(EnvironmentCatalog.safeParse({ environments: [env("prod", "stage")] }).success).toBe(false);
    expect(EnvironmentCatalog.safeParse({ environments: [env("Bad Name", "dev")] }).success).toBe(false);
  });

  it("resolves a level or an environment name", () => {
    const envs = [
      { tier: "dev" as const, name: null },
      { tier: "stage" as const, name: "uat" },
    ];
    expect(resolveEnvironment(envs, "uat")?.tier).toBe("stage");
    expect(resolveEnvironment(envs, "stage")?.name).toBe("uat");
    expect(resolveEnvironment(envs, "dev")?.tier).toBe("dev");
    expect(resolveEnvironment(envs, "prod")).toBeUndefined();
  });
});
