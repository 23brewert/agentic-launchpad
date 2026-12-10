import { describe, expect, it } from "vitest";
import { ApiError } from "../api.js";
import { deployProblem } from "./DeployDialog.js";
import {
  levelsOf,
  nextEnvFor,
  shortRef,
  waiverState,
} from "./ReleasesPanel.js";

describe("releases", () => {
  it("moves images one tier at a time", () => {
    expect(nextEnvFor(null)?.tier).toBe("dev");
    expect(nextEnvFor("dev")?.tier).toBe("test");
    expect(nextEnvFor("stage")?.tier).toBe("prod");
    expect(nextEnvFor("prod")).toBeUndefined();
  });

  it("shortens digests for tables", () => {
    expect(shortRef(`registry.example.com/team/app@sha256:${"ab".repeat(32)}`)).toBe("registry.example.com/team/app@abababababab");
  });

  it("shows approved waivers past their end as expired", () => {
    const now = Date.parse("2026-12-08T00:00:00Z");
    expect(waiverState({ status: "approved", expiresAt: "2026-12-01T00:00:00Z" }, now).label).toBe("Expired");
    expect(waiverState({ status: "approved", expiresAt: "2026-12-20T00:00:00Z" }, now)).toEqual({ label: "Approved", tone: "ok" });
    expect(waiverState({ status: "requested", expiresAt: "2026-12-20T00:00:00Z" }, now).label).toBe("Requested");
  });
});

describe("deploy problems", () => {
  it("lists spec issues by path", () => {
    const error = new ApiError(400, "invalid_spec", undefined, { issues: [{ path: "services[0].port", message: "expected a number" }] });
    expect(deployProblem(error)).toEqual({ message: "launchpad.yaml is not valid.", items: ["services[0].port: expected a number"] });
  });

  it("names services without an admitted image", () => {
    const error = new ApiError(409, "images_not_admitted", "no image admitted to dev for: api", { services: ["api"] });
    const problem = deployProblem(error);
    expect(problem.items).toEqual(["api"]);
    expect(problem.message).toContain("Promote an image");
  });

  it("explains a server without GitOps", () => {
    expect(deployProblem(new ApiError(503, "gitops_not_configured", "set LAUNCHPAD_GITOPS_REPOSITORY")).message).toContain("LAUNCHPAD_GITOPS_REPOSITORY");
  });
});

describe("projects with their own environments", () => {
  it("promotes to the next environment the project has", () => {
    const envs = [{ tier: "dev" as const }, { tier: "prod" as const }];
    expect(nextEnvFor(null, envs)?.tier).toBe("dev");
    expect(nextEnvFor("dev", envs)?.tier).toBe("prod");
    expect(nextEnvFor("prod", envs)).toBeUndefined();
    expect(nextEnvFor(null, [{ tier: "stage" }])?.tier).toBe("stage");
  });

  it("follows several environments on one level by name", () => {
    const envs = [
      { tier: "test" as const, name: "qa", label: "QA" },
      { tier: "test" as const, name: "sit", label: "SIT" },
      { tier: "prod" as const, name: "prod", label: "Prod" },
    ];
    expect(nextEnvFor(null, envs)?.name).toBe("qa");
    expect(nextEnvFor("qa", envs)?.name).toBe("sit");
    expect(nextEnvFor("sit", envs)?.name).toBe("prod");
    expect(levelsOf(envs)).toEqual([
      { tier: "test", label: "QA, SIT" },
      { tier: "prod", label: "Prod" },
    ]);
  });
});
