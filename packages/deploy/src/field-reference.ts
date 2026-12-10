import { z } from "zod";
import { ENVIRONMENT_TIERS } from "@launchpad/core";
import { LaunchpadSpec } from "./spec.js";

/**
 * Every launchpad.yaml field, generated from the zod schema and its .meta()
 * descriptions, so the reference agents read (get_config_reference) and the
 * docs page can never drift from what validate_config accepts.
 */

interface JsonSchema {
  type?: string | string[];
  const?: unknown;
  enum?: unknown[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  additionalProperties?: JsonSchema | boolean;
  propertyNames?: JsonSchema;
  anyOf?: JsonSchema[];
  default?: unknown;
  description?: string;
  examples?: unknown[];
  allowed?: string;
  perTier?: boolean;
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
}

export interface FieldDoc {
  /** Dotted path, with [] for list items: services[].ingress.path. */
  path: string;
  /** The object the field belongs to: "" for the top level, services[] and so on. */
  parent: string;
  name: string;
  type: string;
  required: boolean;
  default?: unknown;
  allowed?: string;
  description: string;
  examples: unknown[];
}

export function specJsonSchema(): JsonSchema {
  return z.toJSONSchema(LaunchpadSpec, { io: "input", unrepresentable: "any" }) as JsonSchema;
}

function isObject(s: JsonSchema): boolean {
  return s.type === "object" && !!s.properties;
}

/** The single non-per-tier branch of a per-tier union. */
function perTierBase(s: JsonSchema): JsonSchema | undefined {
  if (!s.perTier || !s.anyOf) return undefined;
  return s.anyOf.find((b) => !(b.type === "object" && b.propertyNames));
}

function typeOf(s: JsonSchema): string {
  const base = perTierBase(s);
  if (base) return `${typeOf(base)}, or one per level`;
  if (s.const !== undefined) return `\`${String(s.const)}\``;
  if (s.enum) return s.enum.map((v) => `\`${String(v)}\``).join(" or ");
  if (s.type === "array") {
    const item = s.items ? typeOf(s.items) : "value";
    return `list of ${/^(string|object|boolean|whole number|number)$/.test(item) ? `${item}s` : item}`;
  }
  if (s.type === "object" && s.additionalProperties && typeof s.additionalProperties === "object") {
    return `map of name to ${typeOf(s.additionalProperties)}`;
  }
  if (s.type === "integer") return "whole number";
  if (Array.isArray(s.type)) return s.type.join(" or ");
  return s.type ?? "any";
}

function allowedOf(s: JsonSchema): string | undefined {
  const base = perTierBase(s);
  if (base) {
    const inner = allowedOf(base);
    const levels = ENVIRONMENT_TIERS.join(", ");
    return `${inner ? `${inner}; or ` : ""}per level, a map with any of ${levels} as keys`;
  }
  const parts: string[] = [];
  if (s.allowed) parts.push(s.allowed);
  else if (s.enum) parts.push(`one of ${s.enum.map(String).join(", ")}`);
  else if (s.type === "integer" || s.type === "number") {
    if (s.minimum !== undefined && s.maximum !== undefined) parts.push(`${s.minimum} to ${s.maximum}`);
  }
  if (s.type === "array") {
    const item = s.items ? allowedOf(s.items) : undefined;
    if (item) parts.push(`each: ${item}`);
    if (s.minItems !== undefined && s.maxItems !== undefined) parts.push(`${s.minItems} to ${s.maxItems} entries`);
    else if (s.minItems) parts.push(`at least ${s.minItems}`);
  }
  if (s.type === "object" && s.additionalProperties && typeof s.additionalProperties === "object") {
    const key = s.propertyNames ? allowedOf(s.propertyNames) : undefined;
    const value = allowedOf(s.additionalProperties);
    if (key) parts.push(`names: ${key}`);
    if (value) parts.push(`values: ${value}`);
  }
  return parts.length ? parts.join("; ") : undefined;
}

function walk(schema: JsonSchema, parent: string, out: FieldDoc[]): void {
  const required = new Set(schema.required ?? []);
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const path = parent ? `${parent}.${name}` : name;
    const doc: FieldDoc = {
      path,
      parent,
      name,
      type: isObject(field) ? "object" : typeOf(field),
      required: required.has(name),
      ...(field.default !== undefined ? { default: field.default } : {}),
      description: field.description ?? "",
      examples: field.examples ?? [],
    };
    const allowed = isObject(field) ? undefined : allowedOf(field);
    if (allowed) doc.allowed = allowed;
    out.push(doc);
    if (isObject(field)) walk(field, path, out);
    else if (field.type === "array" && field.items && isObject(field.items)) {
      if (!doc.description && field.items.description) doc.description = field.items.description;
      walk(field.items, `${path}[]`, out);
    }
  }
}

/** Every field of launchpad.yaml, in schema order. */
export function specFields(): FieldDoc[] {
  const out: FieldDoc[] = [];
  walk(specJsonSchema(), "", out);
  return out;
}

function inline(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length ? `{ ${entries.map(([k, v]) => `${k}: ${inline(v)}`).join(", ")} }` : "{}";
  }
  return String(value);
}

/** Table cell text: placeholders such as http://<name> go in code spans, so Markdown does not read them as HTML. */
const cell = (text: string) =>
  text
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ")
    .replace(/[^\s`(),;]*<[^>\s]+>[^\s`(),;]*/g, (token) => {
      const trail = /[.:]$/.test(token) ? token.slice(-1) : "";
      return `\`${trail ? token.slice(0, -1) : token}\`${trail}`;
    });

/** Markdown tables, one per object, for the reference and the docs page. */
export function fieldReferenceMarkdown(): string {
  const fields = specFields();
  const groups = new Map<string, FieldDoc[]>();
  for (const f of fields) groups.set(f.parent, [...(groups.get(f.parent) ?? []), f]);
  const sections: string[] = [];
  for (const [parent, docs] of groups) {
    const title = parent ? `\`${parent}\`` : "Top level";
    const intro = parent ? fields.find((f) => f.path === parent.replace(/\[\]$/, ""))?.description : undefined;
    const rows = docs.map((f) => {
      const required = f.required ? "yes" : "no";
      const def = f.type === "object" && f.default !== undefined ? "each field's default" : f.default !== undefined ? `\`${inline(f.default)}\`` : "";
      const example = f.examples.length ? f.examples.map((e) => `\`${inline(e)}\``).join(", ") : "";
      return `| \`${f.name}\` | ${cell(f.type)} | ${required} | ${cell(def)} | ${cell(f.allowed ?? "")} | ${cell(f.description)} | ${cell(example)} |`;
    });
    sections.push(
      [
        `### ${title}`,
        "",
        ...(intro ? [intro, ""] : []),
        "| Field | Type | Required | Default | Allowed values | Meaning | Example |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        ...rows,
      ].join("\n"),
    );
  }
  return sections.join("\n\n");
}
