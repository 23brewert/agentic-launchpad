// Generates docs/helm-values.md from the chart's values.yaml and its comments,
// so the reference lists every value the chart takes and cannot drift from it.
// Run `pnpm --filter @launchpad/docs values` after changing values.yaml; a test
// fails while the page is out of date.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
export const VALUES_FILE = `${root}deploy/helm/launchpad/values.yaml`;
export const PAGE_FILE = `${root}docs/helm-values.md`;

/**
 * Every value in values.yaml with its dotted path, default and the comment
 * above it. Lists are one entry; their items are not walked.
 * @param {string} text
 * @returns {{ path: string, depth: number, default: string, comment: string, map: boolean }[]}
 */
export function parseValues(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  const stack = [];
  let comment = [];
  let skipDeeperThan = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (skipDeeperThan >= 0) {
      if (trimmed === "" || indent > skipDeeperThan || (indent === skipDeeperThan && trimmed.startsWith("- "))) continue;
      skipDeeperThan = -1;
    }
    if (trimmed === "") {
      comment = [];
      continue;
    }
    if (trimmed.startsWith("#")) {
      const text = trimmed.replace(/^#\s?/, "");
      // Commented-out examples (YAML after the hash) are not descriptions.
      if (/^\s*-\s|^\s{2,}/.test(text)) continue;
      comment.push(text);
      continue;
    }
    const match = /^([A-Za-z0-9_]+):(?:\s+(.*))?$/.exec(trimmed);
    if (!match) {
      comment = [];
      continue;
    }
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const key = match[1];
    const value = (match[2] ?? "").replace(/\s+#.*$/, "");
    const path = [...stack.map((s) => s.key), key].join(".");
    const next = lines.slice(i + 1).find((l) => l.trim() !== "" && !l.trim().startsWith("#"));
    const nextIndent = next ? next.length - next.trimStart().length : 0;
    const isList = value === "" && next !== undefined && next.trim().startsWith("- ") && nextIndent >= indent;
    const isMap = value === "" && !isList && nextIndent > indent;
    out.push({
      path,
      depth: stack.length,
      default: isList ? "a list, see values.yaml" : isMap ? "" : value,
      comment: comment.join(" ").trim(),
      map: isMap,
    });
    comment = [];
    if (isMap) stack.push({ key, indent });
    if (isList) skipDeeperThan = indent;
  }
  return out;
}

/** Escapes pipes and puts placeholders such as <appUrl>/mcp in code spans, so Markdown does not read them as HTML. */
const cell = (s) =>
  s
    .replace(/\|/g, "\\|")
    .split("`")
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/[^\s`(),;]*<[^>\s]+>[^\s`(),;]*/g, (token) => {
            const trail = /[.:]$/.test(token) ? token.slice(-1) : "";
            return `\`${trail ? token.slice(0, -1) : token}\`${trail}`;
          }),
    )
    .join("`");

/** @param {string} text values.yaml */
export function valuesPage(text) {
  const values = parseValues(text);
  const sections = new Map();
  for (const v of values) {
    const top = v.path.split(".")[0];
    const section = v.depth === 0 && !v.map ? "" : top;
    if (!sections.has(section)) sections.set(section, []);
    sections.get(section).push(v);
  }
  const parts = [
    "# Helm values reference",
    "",
    "<!-- Generated from deploy/helm/launchpad/values.yaml by `pnpm --filter @launchpad/docs values`. Do not edit by hand. -->",
    "",
    "Every value the Launchpad chart takes, with its default and what it does, generated from",
    "[values.yaml](https://github.com/23brewert/agentic-launchpad/blob/main/deploy/helm/launchpad/values.yaml).",
    "Secrets are never values: create Kubernetes Secrets and point the chart at them under `secrets`.",
    "[install.md](install.md) walks through a first install and [first-cluster.md](first-cluster.md) lists",
    "what each workload cluster needs.",
  ];
  for (const [section, rows] of sections) {
    parts.push("", section ? `## \`${section}\`` : "## Top level", "", "| Value | Default | Meaning |", "| --- | --- | --- |");
    for (const v of rows) {
      const def = v.map ? "" : v.default === "" ? "empty" : `\`${cell(v.default)}\``;
      parts.push(`| \`${v.path}\` | ${def} | ${cell(v.comment)} |`);
    }
  }
  return `${parts.join("\n")}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(PAGE_FILE, valuesPage(readFileSync(VALUES_FILE, "utf8")));
  console.log(`wrote ${PAGE_FILE}`);
}
