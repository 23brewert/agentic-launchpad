import type { ContextCategory, ContextPriority, ContextScope } from "@launchpad/core";
import type { ContextDocumentDraft, ContextDocumentView } from "../api.js";

export interface ContextForm {
  slug: string;
  slugEdited: boolean;
  title: string;
  category: ContextCategory;
  priority: ContextPriority;
  summary: string;
  body: string;
  scopeType: ContextScope["type"];
  scopeId: string;
  changeNote: string;
}

/** A document slug from its title: lowercase words joined by single hyphens. */
export function slugify(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

export function emptyForm(): ContextForm {
  return { slug: "", slugEdited: false, title: "", category: "engineering", priority: "reference", summary: "", body: "", scopeType: "global", scopeId: "", changeNote: "" };
}

export function formFrom(doc: ContextDocumentView): ContextForm {
  return {
    slug: doc.slug,
    slugEdited: true,
    title: doc.title,
    category: doc.category,
    priority: doc.priority,
    summary: doc.summary,
    body: doc.body,
    scopeType: doc.scope.type,
    scopeId: doc.scope.type === "global" ? "" : doc.scope.id,
    changeNote: "",
  };
}

/** Typing a title fills the slug until someone edits the slug by hand. */
export function withTitle(form: ContextForm, title: string): ContextForm {
  return { ...form, title, ...(form.slugEdited ? {} : { slug: slugify(title) }) };
}

export function formToDraft(form: ContextForm): ContextDocumentDraft {
  const scope: ContextScope = form.scopeType === "global" ? { type: "global" } : { type: form.scopeType, id: form.scopeId };
  return {
    slug: form.slug,
    title: form.title.trim(),
    category: form.category,
    priority: form.priority,
    summary: form.summary.trim(),
    body: form.body,
    scope,
    ...(form.changeNote.trim() ? { changeNote: form.changeNote.trim() } : {}),
  };
}

/** Rough size an agent pays to read the document: about four characters per token. */
export function approxTokens(body: string): number {
  return Math.ceil(body.length / 4);
}
