// Skills (sandbox notes, "Skills"): integrations that run in a bot's
// sandbox. Each is a folder in the repository's skills/ directory (shipped
// in the brokk-core image): SKILL.md with a small front matter (name,
// title, description, requires: sandbox) and instructions, plus the scripts
// it names. A bot granted a skill sees its title and description in its
// prompt; the folder is copied into its sandbox (files/skills/<name>/)
// before its next command, and the bot reads SKILL.md there when it needs
// it. A skill's one capability is `use`.
//
// A skill names the packages it needs in the sandbox, Python and Node.js
// only for now, in its front matter (comma-separated, pinned):
//
//   python: gpxpy==1.6.2, lxml==6.1.3
//   node: csv-parse@5.6.0
//
// Before the skill is first used in a sandbox, what is not there already
// (the sandbox image bundles some) is installed into the bot's volume
// (sandbox/skill-delivery.ts).

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { Sql } from "postgres";

export const SKILL_CAPABILITY = "use";
/** Where skills are, from apps/core/dist/skills/ (also /app/skills in the image). */
export const SKILLS_DIR_DEFAULT = fileURLToPath(
  new URL("../../../../skills/", import.meta.url),
);

const NAME = /^[a-z][a-z0-9-]{0,39}$/;
const FILE_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const MAX_FILES = 50;
const MAX_BYTES = 2 * 1024 * 1024;

export interface SkillFile {
  /** Relative to the skill folder, "/"-separated. */
  path: string;
  bytes: Buffer;
}

export interface SkillPackages {
  /** pip requirements: `name==1.2.3` (also `>=` and `~=`, extras allowed). */
  python: string[];
  /** npm packages: `name@1.2.3` or `@scope/name@1.2.3`. */
  node: string[];
}

/** A pinned pip requirement, nothing a shell could read as more. */
export const PYTHON_REQUIREMENT =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(\[[a-z0-9_,-]{1,50}\])?(==|>=|~=)[0-9][A-Za-z0-9.*+!-]{0,40}$/;
/** An npm package at a version or range. */
export const NODE_PACKAGE =
  /^(@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,100}@[0-9^~][0-9A-Za-z.+-]{0,40}$/;
const MAX_PACKAGES = 30;

export interface Skill {
  name: string;
  title: string;
  description: string;
  requiresSandbox: true;
  packages: SkillPackages;
  files: SkillFile[];
  /** Of every file's path and bytes: a changed skill is copied in again. */
  hash: string;
}

export class SkillError extends Error {
  constructor(skill: string, problem: string) {
    super(`skill ${skill}: ${problem}`);
    this.name = "SkillError";
  }
}

/** SKILL.md's front matter: `key: value` lines between two `---` lines. */
export function frontMatter(text: string): Record<string, string> {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m?.[1]) return {};
  const out: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-z][a-z_-]*):\s*(.*)$/.exec(line.trim());
    if (kv?.[1]) out[kv[1]] = (kv[2] ?? "").replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

async function filesOf(dir: string, root = dir): Promise<SkillFile[]> {
  const out: SkillFile[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (!FILE_SEGMENT.test(e.name) || e.name === "__pycache__") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesOf(p, root)));
    else if (e.isFile())
      out.push({
        path: relative(root, p).split("\\").join("/"),
        bytes: await readFile(p),
      });
  }
  return out;
}

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

/** The `python` and `node` lines of a skill's front matter, checked. */
export function skillPackages(
  skill: string,
  fm: Record<string, string>,
): SkillPackages {
  const python = list(fm["python"]);
  const node = list(fm["node"]);
  for (const p of python)
    if (!PYTHON_REQUIREMENT.test(p))
      throw new SkillError(
        skill,
        `python package not pinned or not valid: ${p}`,
      );
  for (const n of node)
    if (!NODE_PACKAGE.test(n))
      throw new SkillError(
        skill,
        `node package not valid (name@version): ${n}`,
      );
  if (python.length + node.length > MAX_PACKAGES)
    throw new SkillError(skill, "too many packages");
  return { python, node };
}

/** Every skill under `dir`, by name; a folder without SKILL.md is not one. */
export async function loadSkills(dir: string): Promise<Skill[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: Skill[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const folder = join(dir, e.name);
    const md = join(folder, "SKILL.md");
    if (!(await stat(md).catch(() => undefined))) continue;
    const fm = frontMatter(await readFile(md, "utf8"));
    const name = fm["name"] ?? "";
    if (!NAME.test(name) || name !== e.name)
      throw new SkillError(e.name, "name must match its folder (a-z, 0-9, -)");
    if (!fm["title"] || !fm["description"])
      throw new SkillError(name, "needs a title and a description");
    if (fm["requires"] !== "sandbox")
      throw new SkillError(name, "requires: sandbox is the only kind built");
    const packages = skillPackages(name, fm);
    const files = (await filesOf(folder)).sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    if (files.length > MAX_FILES) throw new SkillError(name, "too many files");
    if (files.reduce((n, f) => n + f.bytes.length, 0) > MAX_BYTES)
      throw new SkillError(name, "too large");
    const h = createHash("sha256");
    for (const f of files) h.update(f.path).update("\0").update(f.bytes);
    h.update(JSON.stringify(packages));
    skills.push({
      name,
      title: fm["title"],
      description: fm["description"],
      requiresSandbox: true,
      packages,
      files,
      hash: h.digest("hex").slice(0, 16),
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

/** Each skill as a row of `integrations` (grants refer to it), marked as needing the sandbox. */
export async function registerSkills(
  sql: Sql,
  skills: readonly Skill[],
): Promise<void> {
  for (const s of skills)
    await sql`
      insert into integrations (name, capabilities, requires_sandbox)
      values (${s.name}, ${[SKILL_CAPABILITY]}::text[], true)
      on conflict (name) do update
        set capabilities = excluded.capabilities, requires_sandbox = true`;
}

let current: readonly Skill[] = [];

/** The skills loaded at start (main.ts). */
export function skills(): readonly Skill[] {
  return current;
}

export function setSkills(list: readonly Skill[]): void {
  current = list;
}

export function skill(name: string): Skill | undefined {
  return current.find((s) => s.name === name);
}
