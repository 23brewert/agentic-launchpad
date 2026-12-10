import { describe, expect, it } from "vitest";
import { checkFleetWatch, type ReportedGitRepo, sameRepo } from "./fleet-watch.js";

const expected = { repo: "https://github.com/example-org/deployments.git", branch: "main", path: "fleet/gitrepos", workspace: "fleet-local" };
const repo = (over: Partial<ReportedGitRepo>): ReportedGitRepo => ({
  namespace: "fleet-local",
  name: "launchpad-environments",
  repo: "https://github.com/example-org/deployments",
  branch: "main",
  paths: ["fleet/gitrepos"],
  ready: true,
  ...over,
});
const on = (repos: ReportedGitRepo[] | undefined) => new Map([["local", repos]]);

describe("Fleet watch check", () => {
  it("treats URL spellings of one repository as the same", () => {
    expect(sameRepo("https://github.com/Example-Org/deployments.git", "git@github.com:example-org/deployments")).toBe(true);
    expect(sameRepo("https://git@github.com/example-org/deployments/", "https://github.com/example-org/deployments")).toBe(true);
    expect(sameRepo("https://github.com/example-org/agentic-launchpad", "https://github.com/example-org/deployments")).toBe(false);
  });

  it("finds the GitRepo that watches the folder", () => {
    expect(checkFleetWatch(expected, on([repo({})])).state).toBe("ok");
    expect(checkFleetWatch(expected, on([repo({ ready: false, message: "auth failed" })]))).toMatchObject({ state: "not_ready", message: expect.stringContaining("auth failed") });
    expect(checkFleetWatch(expected, on([repo({ paths: ["./fleet/gitrepos/"] })])).state).toBe("ok");
  });

  it("warns about the code repository, another folder, another branch or nothing at all", () => {
    const wrong = checkFleetWatch(expected, on([repo({ repo: "https://github.com/example-org/agentic-launchpad" })]));
    expect(wrong.state).toBe("wrong_repo");
    expect(wrong.message).toContain("not the code repository");
    expect(checkFleetWatch(expected, on([repo({ paths: ["fleet/clusters/lab/gitrepos"] })])).state).toBe("wrong_path");
    expect(checkFleetWatch(expected, on([repo({ branch: undefined })])).state).toBe("wrong_branch");
    expect(checkFleetWatch(expected, on([])).state).toBe("missing");
    expect(checkFleetWatch(expected, on(undefined)).state).toBe("unknown");
    expect(checkFleetWatch(expected, new Map()).state).toBe("unknown");
  });
});
