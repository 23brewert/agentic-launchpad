import { describe, expect, it } from "vitest";
import type { EnvironmentDefinition } from "../api.js";
import { addableEnvironments } from "../projects/EnvironmentCards.js";
import { defaultChoice } from "../projects/NewProjectPage.js";
import { draftProblem, sortDefinitions } from "./EnvironmentsPage.js";

const env = (name: string, tier: EnvironmentDefinition["tier"], d = true): EnvironmentDefinition => ({ name, label: name.toUpperCase(), tier, default: d });

describe("environment catalog editing", () => {
  it("sorts by level, then name", () => {
    expect(sortDefinitions([env("prod", "prod"), env("uat", "stage"), env("qa", "test"), env("dev", "dev")]).map((d) => d.name)).toEqual([
      "dev",
      "qa",
      "uat",
      "prod",
    ]);
  });

  it("explains drafts the API would refuse", () => {
    expect(draftProblem([])).toMatch(/at least one/);
    expect(draftProblem([env("dev", "dev", false)])).toMatch(/default/);
    expect(draftProblem([env("qa", "test"), env("sit", "test")])).toMatch(/qa and sit/);
    expect(draftProblem([env("qa", "test"), env("sit", "test", false)])).toBeUndefined();
  });

  it("new projects start from the defaults, one per level", () => {
    expect(defaultChoice([env("dev", "dev"), env("qa", "test", false), env("uat", "stage"), env("prod", "prod")])).toEqual({
      dev: "dev",
      stage: "uat",
      prod: "prod",
    });
  });

  it("offers only levels the project does not use yet", () => {
    const catalog = [env("dev", "dev"), env("qa", "test", false), env("sit", "test", false), env("prod", "prod")];
    const project = { environments: [{ tier: "dev" as const }, { tier: "prod" as const }] } as never;
    expect(addableEnvironments(catalog, project).map((d) => d.name)).toEqual(["qa", "sit"]);
  });
});
