import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { color } from "./tokens.js";

const css = readFileSync(new URL("./tokens.css", import.meta.url), "utf8");

function cssVars(selector: string): Record<string, string> {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("}", start));
  return Object.fromEntries([...body.matchAll(/--lp-([\w-]+):\s*(#[0-9a-fA-F]{6});/g)].map((m) => [m[1], m[2]]));
}

describe("tokens.css", () => {
  it("matches the light palette", () => {
    expect(cssVars(":root")).toEqual(color.light);
  });

  it("matches the dark palette", () => {
    expect(cssVars(".dark")).toEqual(color.dark);
  });

  it("defines the same tokens in both themes", () => {
    expect(Object.keys(color.dark).sort()).toEqual(Object.keys(color.light).sort());
  });
});

describe("spacing", () => {
  it("names each step by its multiple of 4 px", async () => {
    const { space } = await import("./tokens.js");
    for (const [name, px] of Object.entries(space)) {
      expect(px).toBe(Number(name) * 4);
      expect(css).toContain(`--lp-space-${name}: ${px}px;`);
    }
  });
});
