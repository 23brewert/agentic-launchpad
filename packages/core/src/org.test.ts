import { describe, expect, it } from "vitest";
import { CreateProjectInput, normalizeRepoUrl } from "./org.js";

describe("normalizeRepoUrl", () => {
  it.each([
    ["git@github.com:example/shop.git", "https://github.com/example/shop"],
    ["git@gitlab.example.com:group/sub/app", "https://gitlab.example.com/group/sub/app"],
    ["ssh://git@bitbucket.org/example/shop.git", "https://bitbucket.org/example/shop"],
    ["ssh://git@git.example.com:2222/team/app.git/", "https://git.example.com/team/app"],
    ["https://github.com/example/shop", "https://github.com/example/shop"],
  ])("%s becomes %s", (input, expected) => {
    expect(normalizeRepoUrl(input)).toBe(expected);
  });

  it("accepts SSH remotes and refuses non-URLs in create_project", () => {
    const base = { slug: "shop", name: "Shop", teamId: "00000000-0000-4000-8000-000000000000", costCenter: "cc-1" };
    expect(CreateProjectInput.safeParse({ ...base, repoUrl: "git@github.com:example/shop.git" }).success).toBe(true);
    expect(CreateProjectInput.safeParse({ ...base, repoUrl: "not a repo" }).success).toBe(false);
  });
});
