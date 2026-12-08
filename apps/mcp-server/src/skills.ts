import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

export interface Skill {
  name: string;
  description: string;
  body: string;
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** Parses a SKILL.md file: YAML-style front matter with name and description, then the body. */
export function parseSkill(source: string): Skill {
  const match = FRONT_MATTER.exec(source);
  if (!match) throw new Error("SKILL.md is missing front matter");
  const [, header = "", body = ""] = match;
  const fields = new Map<string, string>();
  for (const line of header.split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim());
  }
  const name = fields.get("name");
  const description = fields.get("description");
  if (!name || !description) throw new Error("SKILL.md needs name and description");
  return { name, description, body: body.trim() };
}

/** Loads every `<dir>/<skill>/SKILL.md` under the skills directory. */
export async function loadSkills(skillsDir: string): Promise<Skill[]> {
  const entries = await readdir(skillsDir, { withFileTypes: true });
  const skills: Skill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(skillsDir, entry.name, "SKILL.md");
    try {
      skills.push(parseSkill(await readFile(file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}
