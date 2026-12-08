/** A Dockerfile instruction with its 1-based starting line. */
export interface Instruction {
  line: number;
  keyword: string;
  args: string;
}

export interface Stage {
  /** Base image reference as written, with build args substituted where known. */
  from: string;
  /** Stage name from `FROM ... AS name`. */
  name?: string;
  line: number;
  instructions: Instruction[];
}

/**
 * Parses a Dockerfile or Containerfile into stages. Handles comments, line
 * continuations, parser directives and simple ${ARG} / $ARG substitution in
 * FROM lines. Good enough for policy checks, not a full BuildKit frontend.
 */
export function parseDockerfile(text: string): { args: Record<string, string>; stages: Stage[] } {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const instructions: Instruction[] = [];
  let pending: { line: number; text: string } | undefined;
  lines.forEach((raw, i) => {
    const trimmed = raw.trim();
    if (!pending && (trimmed === "" || trimmed.startsWith("#"))) return;
    if (pending && trimmed.startsWith("#")) return;
    const continued = /\\\s*$/.test(raw);
    const piece = continued ? raw.replace(/\\\s*$/, "") : raw;
    pending = pending ? { line: pending.line, text: `${pending.text} ${piece.trim()}` } : { line: i + 1, text: piece.trim() };
    if (!continued) {
      const match = /^(\S+)\s*(.*)$/.exec(pending.text);
      if (match) instructions.push({ line: pending.line, keyword: match[1]!.toUpperCase(), args: match[2]!.trim() });
      pending = undefined;
    }
  });

  const args: Record<string, string> = {};
  const stages: Stage[] = [];
  for (const ins of instructions) {
    if (ins.keyword === "FROM") {
      const parts = ins.args.split(/\s+/).filter((p) => !p.startsWith("--"));
      const from = substitute(parts[0] ?? "", args);
      const asIndex = parts.findIndex((p) => p.toUpperCase() === "AS");
      const name = asIndex >= 0 ? parts[asIndex + 1] : undefined;
      stages.push({ from, ...(name ? { name } : {}), line: ins.line, instructions: [] });
      continue;
    }
    const current = stages.at(-1);
    if (!current && ins.keyword === "ARG") {
      // ARGs before the first FROM can be used in FROM lines.
      for (const decl of ins.args.split(/\s+/)) {
        const [key, ...value] = decl.split("=");
        if (key && value.length) args[key] = value.join("=").replace(/^["']|["']$/g, "");
      }
      continue;
    }
    current?.instructions.push(ins);
  }
  return { args, stages };
}

function substitute(value: string, args: Record<string, string>): string {
  return value
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, key: string, fallback?: string) => args[key] ?? fallback ?? `\${${key}}`)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, key: string) => args[key] ?? `$${key}`);
}

/** The value of the last USER in a stage, without the group. */
export function finalUser(stage: Stage): { user: string; line: number } | undefined {
  const user = stage.instructions.filter((i) => i.keyword === "USER").at(-1);
  if (!user) return undefined;
  return { user: user.args.split(":")[0]!.trim(), line: user.line };
}

/** Ports declared with EXPOSE, ignoring protocols. */
export function exposedPorts(stage: Stage): number[] {
  return stage.instructions
    .filter((i) => i.keyword === "EXPOSE")
    .flatMap((i) => i.args.split(/\s+/))
    .map((p) => Number.parseInt(p, 10))
    .filter((p) => Number.isInteger(p));
}

/** Key/value pairs from ENV or ARG, accepting both `KEY=value` and the legacy `KEY value` form. */
export function keyValues(ins: Instruction): Array<{ key: string; value: string | undefined }> {
  if (!ins.args.includes("=")) {
    const [key, ...rest] = ins.args.split(/\s+/);
    return key ? [{ key, value: ins.keyword === "ENV" ? rest.join(" ") : undefined }] : [];
  }
  const out: Array<{ key: string; value: string | undefined }> = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*)(?:=("(?:[^"\\]|\\.)*"|'[^']*'|\S*))?/g;
  for (const match of ins.args.matchAll(re)) {
    out.push({ key: match[1]!, value: match[2]?.replace(/^["']|["']$/g, "") });
  }
  return out;
}
