import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EFFECT_CATALOG } from "@video-studio/project-schema";
import { describe, expect, it } from "vitest";
import { listSkills, parseSkillFrontMatter, readSkill } from "../apps/mcp-server/src/skills.js";

/**
 * The production skills are documentation that agents act on, so they are
 * checked like code: structure, links, and every tool, parameter, preset or
 * effect they name must exist in the source.
 */

const root = fileURLToPath(new URL("..", import.meta.url));
const skillsDir = path.join(root, "skills");
const skillNames = readdirSync(skillsDir, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name)
  .sort();

function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts") && !e.name.endsWith(".test.ts"))
    .map((e) => path.join(e.parentPath, e.name));
}

const sources = [
  ...sourceFiles(path.join(root, "apps/mcp-server/src")),
  ...readdirSync(path.join(root, "packages")).flatMap((p) => sourceFiles(path.join(root, "packages", p, "src"))),
  ...readdirSync(path.join(root, "integrations")).flatMap((p) => sourceFiles(path.join(root, "integrations", p, "src")))
].map((f) => readFileSync(f, "utf8"));

const tools = new Set(sources.flatMap((s) => [...s.matchAll(/registerTool\(\s*"([a-z_]+)"/g)].map((m) => m[1]!)));
/** Every snake_case word in the source: parameters, presets, check names, strategies, output fields. */
const vocabulary = new Set(
  sources.flatMap((s) => [
    ...[...s.matchAll(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g)].map((m) => m[0]),
    // Single words count when the code uses them as a string ("mask", "inside") or an object key (aspect:, trigger:).
    ...[...s.matchAll(/"([a-z][a-z0-9]*)"/g)].map((m) => m[1]!),
    ...[...s.matchAll(/\b([a-z][a-z0-9]*)\??:\s/g)].map((m) => m[1]!)
  ])
);
const plannedEffects = new Set(EFFECT_CATALOG.filter((e) => e.status === "planned").map((e) => e.id));

const SECTIONS = ["## Rules", "## Examples", "## Anti-patterns", "## Validation criteria"];

describe("production skills", () => {
  it("covers the 17 areas of the brief", () => {
    expect(skillNames).toEqual([
      "accessibility",
      "asset-licensing",
      "caption-design",
      "cinematic-storytelling",
      "color-grading",
      "continuity-editing",
      "editing-rhythm",
      "export-optimization",
      "product-marketing-video",
      "screen-recording-editing",
      "short-form-video",
      "shot-selection",
      "sound-design",
      "tutorial-video",
      "video-editing",
      "video-qa",
      "visual-composition"
    ]);
    expect(tools.size).toBeGreaterThan(100);
  });

  for (const name of skillNames) {
    describe(name, () => {
      const text = readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8");

      it("has front matter naming the folder and saying when to use it", () => {
        const info = parseSkillFrontMatter(text);
        expect(info?.name).toBe(name);
        expect(info!.description.length).toBeGreaterThan(80);
        expect(info!.description.length).toBeLessThan(1024);
        expect(info!.description).toMatch(/Use (when|for|whenever|before)/);
      });

      it("has rules, examples, anti-patterns and validation criteria, in that order", () => {
        const at = SECTIONS.map((s) => text.indexOf(`\n${s}\n`));
        for (const [i, pos] of at.entries()) expect(pos, `${name} lacks ${SECTIONS[i]}`).toBeGreaterThan(0);
        expect([...at].sort((a, b) => a - b)).toEqual(at);
      });

      it("labels every validation criterion as measured or review", () => {
        const section = text.slice(text.indexOf("\n## Validation criteria\n"));
        const bullets = section.split("\n").filter((l) => l.startsWith("- "));
        expect(bullets.length).toBeGreaterThanOrEqual(3);
        for (const b of bullets) expect(b, b).toMatch(/^- \*\*(measured|review):\*\* /);
        expect(bullets.some((b) => b.startsWith("- **measured:**"))).toBe(true);
        expect(bullets.some((b) => b.startsWith("- **review:**"))).toBe(true);
      });

      it("names only tools, parameters, presets and effects that exist", () => {
        const names = [...text.matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)*)(?::[^`]*)?`/g)].map((m) => m[1]!);
        const unknown = names.filter((n) => !tools.has(n) && !vocabulary.has(n));
        expect(unknown, `${name} names things the code does not have`).toEqual([]);
        expect(names.filter((n) => plannedEffects.has(n)), `${name} recommends planned effects`).toEqual([]);
      });

      it("links only to files that exist", () => {
        for (const m of text.matchAll(/\]\((\.{1,2}\/[^)#]+)\)/g)) {
          expect(existsSync(path.resolve(skillsDir, name, m[1]!)), `${name} links to ${m[1]}`).toBe(true);
        }
      });
    });
  }

  it("serves the skills by name and refuses anything else", async () => {
    const listed = await listSkills(skillsDir);
    expect(listed.map((s) => s.name)).toEqual(skillNames);
    expect(await readSkill("video-qa", skillsDir)).toMatch(/^---\nname: video-qa/);
    for (const bad of ["../package", "video-qa/../../README", "Video-QA", "", "a".repeat(65)]) expect(await readSkill(bad, skillsDir)).toBeUndefined();
  });
});
