import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Production skills (skills/<name>/SKILL.md in the repository), served as MCP
 * resources so clients without native skill support can read them. They are
 * read-only files shipped with the server; nothing here takes a path from a
 * caller, only a validated skill name.
 */

export interface SkillInfo {
  name: string;
  description: string;
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_BYTES = 256 * 1024;

/** The repository's skills/ folder, next to apps/ (dist/skills.js is three levels down). */
export const SKILLS_DIR = fileURLToPath(new URL("../../../skills/", import.meta.url));

/** Read `name:` and `description:` from a SKILL.md front matter block. */
export function parseSkillFrontMatter(text: string): SkillInfo | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return undefined;
  const field = (key: string) => new RegExp(`^${key}:\\s*(.+)$`, "m").exec(m[1]!)?.[1]?.trim();
  const name = field("name");
  const description = field("description");
  return name && description ? { name, description } : undefined;
}

export async function readSkill(name: string, dir = SKILLS_DIR): Promise<string | undefined> {
  if (!NAME.test(name) || name.length > 64) return undefined;
  try {
    const text = await readFile(path.join(dir, name, "SKILL.md"), "utf8");
    return text.length > MAX_BYTES ? text.slice(0, MAX_BYTES) : text;
  } catch {
    return undefined;
  }
}

export async function listSkills(dir = SKILLS_DIR): Promise<SkillInfo[]> {
  let entries: string[];
  try {
    entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
  const skills: SkillInfo[] = [];
  for (const entry of entries.sort()) {
    const text = await readSkill(entry, dir);
    const info = text ? parseSkillFrontMatter(text) : undefined;
    if (info && info.name === entry) skills.push(info);
  }
  return skills;
}
