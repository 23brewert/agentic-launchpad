import { describe, expect, it } from "vitest";
import { approxTokens, emptyForm, formToDraft, slugify, withTitle } from "./contextDraft.js";

describe("context document form", () => {
  it("makes slugs from titles", () => {
    expect(slugify("Security Rules (2027)")).toBe("security-rules-2027");
    expect(slugify("  Café design guide ")).toBe("cafe-design-guide");
  });

  it("fills the slug from the title until it is edited", () => {
    const typed = withTitle(emptyForm(), "Writing style");
    expect(typed.slug).toBe("writing-style");
    expect(withTitle({ ...typed, slug: "style", slugEdited: true }, "Writing style guide").slug).toBe("style");
  });

  it("builds the request with the scope and an optional change note", () => {
    const form = { ...withTitle(emptyForm(), "UI rules"), summary: " Colors and type ", body: "# UI", scopeType: "project" as const, scopeId: "p1" };
    expect(formToDraft(form)).toEqual({
      slug: "ui-rules",
      title: "UI rules",
      category: "engineering",
      priority: "reference",
      summary: "Colors and type",
      body: "# UI",
      scope: { type: "project", id: "p1" },
    });
    expect(formToDraft({ ...form, changeNote: "New palette" }).changeNote).toBe("New palette");
    expect(approxTokens("x".repeat(400))).toBe(100);
  });
});
