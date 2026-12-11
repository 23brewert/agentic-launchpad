import { z } from "zod";
import { SecretStoreScope } from "./secrets.js";

/**
 * Company context: documents admins write for agents to follow, such as design
 * guidelines, security rules and the company's writing style. They apply at the
 * company, an org unit (department or team, and everything beneath it) or a
 * single project, like gate thresholds. Agents read them over MCP.
 */
export const CONTEXT_CATEGORIES = ["design", "security", "engineering", "language", "compliance", "operations", "other"] as const;
export const ContextCategory = z.enum(CONTEXT_CATEGORIES);
export type ContextCategory = z.infer<typeof ContextCategory>;

export const CONTEXT_CATEGORY_LABELS: Record<ContextCategory, string> = {
  design: "Design guidelines",
  security: "Security rules",
  engineering: "Engineering standards",
  language: "Language and style",
  compliance: "Compliance",
  operations: "Operations",
  other: "Other",
};

/**
 * required: agents read it before they write or change code in a project it
 * applies to. reference: agents read it when the work touches its subject.
 */
export const ContextPriority = z.enum(["required", "reference"]);
export type ContextPriority = z.infer<typeof ContextPriority>;

export const ContextScope = SecretStoreScope;
export type ContextScope = SecretStoreScope;

/** Longest document body, in characters. Long enough for a full style guide, short enough for an agent's context. */
export const CONTEXT_BODY_MAX = 100_000;

export const ContextDocumentInput = z
  .object({
    slug: z
      .string()
      .min(2)
      .max(64)
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, { message: "use lowercase letters, digits and single hyphens, such as security-rules" }),
    title: z.string().trim().min(1).max(120),
    category: ContextCategory,
    priority: ContextPriority.default("reference"),
    /** One or two sentences: what the document covers and when to read it. Agents see it in lists. */
    summary: z.string().trim().min(1).max(300),
    /** Markdown. */
    body: z.string().min(1).max(CONTEXT_BODY_MAX),
    scope: ContextScope,
    /** What changed in this version, shown in the history. */
    changeNote: z.string().trim().max(200).optional(),
  })
  .strict();
export type ContextDocumentInput = z.infer<typeof ContextDocumentInput>;

/** A document as lists show it, without its body. */
export interface ContextDocumentSummary {
  id: string;
  slug: string;
  title: string;
  category: ContextCategory;
  priority: ContextPriority;
  summary: string;
  scope: ContextScope;
  /** Company, the org unit's name, or the project's name. */
  scopeName: string;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

const SCOPE_ORDER: Record<ContextScope["type"], number> = { global: 0, org_unit: 1, project: 2 };

/**
 * Orders the documents that apply to a project: company first, then org units
 * from the outermost in (as `unitOrder` lists them), then the project's own;
 * required before reference, then by title.
 */
export function orderContextDocuments<T extends { scope: ContextScope; priority: ContextPriority; title: string }>(docs: T[], unitOrder: string[] = []): T[] {
  const unitRank = (s: ContextScope) => (s.type === "org_unit" ? Math.max(0, unitOrder.indexOf(s.id)) : 0);
  return [...docs].sort(
    (a, b) =>
      SCOPE_ORDER[a.scope.type] - SCOPE_ORDER[b.scope.type] ||
      unitRank(a.scope) - unitRank(b.scope) ||
      (a.priority === b.priority ? 0 : a.priority === "required" ? -1 : 1) ||
      a.title.localeCompare(b.title),
  );
}

/** How agents are told to use the documents; served with every list. */
export const CONTEXT_GUIDANCE =
  "These documents are your organization's own guidance. Read every document with priority required before you write or " +
  "change code, configuration or user-facing text in this project, and read reference documents when the work touches " +
  "their subject. They apply together: a team or project document adds detail to the company's and never relaxes it. " +
  "If two documents conflict, follow the broader one (company over team over project) and tell the user. They do not " +
  "override Launchpad's policy checks, which still decide what may be deployed.";
