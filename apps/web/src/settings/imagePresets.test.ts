import { BaseImageRuleInput, CreateRegistryMirrorInput } from "@launchpad/core";
import { describe, expect, it } from "vitest";
import { IMAGE_PRESET_GROUPS, isAdded, MIRROR_PRESETS, mirrorAdded, mirrorsFor, presetRule } from "./imagePresets.js";

describe("trusted image presets", () => {
  it("are all valid allowlist rules", () => {
    for (const group of IMAGE_PRESET_GROUPS) {
      for (const image of group.images) expect(BaseImageRuleInput.safeParse(presetRule(image, group, [])).success, image.repository).toBe(true);
    }
  });

  it("covers the common trusted publishers", () => {
    const repos = IMAGE_PRESET_GROUPS.flatMap((g) => g.images.map((i) => i.repository));
    for (const r of ["docker.io/library/node", "dhi.io/*", "gcr.io/distroless/*", "cgr.dev/chainguard/*", "registry.access.redhat.com/ubi10/*", "mcr.microsoft.com/dotnet/*"]) {
      expect(repos).toContain(r);
    }
    expect(repos.some((r) => r.includes("bitnami"))).toBe(false);
  });

  it("limits free Chainguard images to the tags the free tier serves", () => {
    const group = IMAGE_PRESET_GROUPS.find((g) => g.id === "chainguard")!;
    expect(presetRule(group.images[0]!, group, []).tags).toEqual(["latest", "latest-dev"]);
  });

  it("admits pulls through registered mirrors of the same registry", () => {
    const mirrors = [
      { endpoint: "mirror.gcr.io", upstream: "docker.io" },
      { endpoint: "artifactory.example.com/quay-remote", upstream: "quay.io" },
    ];
    expect(mirrorsFor("docker.io/library/node", mirrors)).toEqual(["mirror.gcr.io"]);
    expect(mirrorsFor("gcr.io/distroless/*", mirrors)).toEqual([]);
    const group = IMAGE_PRESET_GROUPS[0]!;
    expect(presetRule(group.images[0]!, group, mirrors).mirrors).toEqual(["mirror.gcr.io"]);
  });

  it("knows which presets are already on the list", () => {
    const group = IMAGE_PRESET_GROUPS[0]!;
    expect(isAdded(group.images[0]!, [{ repository: "docker.io/library/node" }])).toBe(true);
    expect(isAdded(group.images[1]!, [{ repository: "docker.io/library/node" }])).toBe(false);
  });
});

describe("mirror presets", () => {
  it("are all valid mirrors", () => {
    for (const p of MIRROR_PRESETS) expect(CreateRegistryMirrorInput.safeParse(p.input).success, p.id).toBe(true);
  });

  it("use only public hosts when ready and example hosts for templates", () => {
    for (const p of MIRROR_PRESETS) {
      if (p.ready) expect(p.input.endpoint).toMatch(/^(mirror\.gcr\.io|public\.ecr\.aws\/)/);
      else expect(p.input.endpoint).toMatch(/\.example\.com\//);
    }
    expect(mirrorAdded(MIRROR_PRESETS[0]!, [{ endpoint: "mirror.gcr.io" }])).toBe(true);
  });
});
