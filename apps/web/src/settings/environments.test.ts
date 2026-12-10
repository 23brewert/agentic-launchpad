import { describe, expect, it } from "vitest";
import type { EnvironmentDefinition } from "../api.js";
import { addableEnvironments } from "../projects/EnvironmentCards.js";
import { defaultChoice } from "../projects/NewProjectPage.js";
import {
  canMove,
  draftProblem,
  moveDefinition,
  placeDefinition,
} from "./EnvironmentsPage.js";

const env = (name: string, tier: EnvironmentDefinition["tier"], d = true): EnvironmentDefinition => ({ name, label: name.toUpperCase(), tier, default: d });

describe("environment catalog editing", () => {
  it("places new environments at the end of their level", () => {
    const list = [env("dev", "dev"), env("qa", "test"), env("prod", "prod")];
    expect(
      placeDefinition(list, env("sit", "test")).map((d) => d.name),
    ).toEqual(["dev", "qa", "sit", "prod"]);
    expect(
      placeDefinition(list, env("uat", "stage")).map((d) => d.name),
    ).toEqual(["dev", "qa", "uat", "prod"]);
  });

  it("reorders only within a level", () => {
    const list = [
      env("dev", "dev"),
      env("qa", "test"),
      env("sit", "test"),
      env("prod", "prod"),
    ];
    expect(canMove(list, 1, -1)).toBe(false);
    expect(canMove(list, 1, 1)).toBe(true);
    expect(moveDefinition(list, 2, -1).map((d) => d.name)).toEqual([
      "dev",
      "sit",
      "qa",
      "prod",
    ]);
    expect(moveDefinition(list, 0, -1)).toBe(list);
  });

  it("explains drafts the API would refuse", () => {
    expect(draftProblem([])).toMatch(/at least one/);
    expect(draftProblem([env("dev", "dev", false)])).toMatch(/default/);
    expect(draftProblem([env("prod", "prod"), env("qa", "test")])).toMatch(
      /cannot go backwards/,
    );
    expect(
      draftProblem([env("qa", "test"), env("sit", "test")]),
    ).toBeUndefined();
  });

  it("new projects start from every default", () => {
    expect(
      defaultChoice([
        env("dev", "dev"),
        env("qa", "test"),
        env("sit", "test"),
        env("uat", "stage", false),
        env("prod", "prod"),
      ]),
    ).toEqual(["dev", "qa", "sit", "prod"]);
  });

  it("offers any environment the project does not have yet", () => {
    const catalog = [
      env("dev", "dev"),
      env("qa", "test", false),
      env("sit", "test", false),
      env("prod", "prod"),
    ];
    const project = {
      environments: [
        { name: "dev", tier: "dev" as const },
        { name: "qa", tier: "test" as const },
      ],
    } as never;
    expect(addableEnvironments(catalog, project).map((d) => d.name)).toEqual([
      "sit",
      "prod",
    ]);
  });
});
