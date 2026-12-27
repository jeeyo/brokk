// Skills (sandbox notes, "Skills"): the catalog from the repository's
// skills/ folder, the rules that tie them to the shell, the prompt part,
// and copying a skill into a sandbox through the real helper.
//
// The database tests are skipped when BROKK_TEST_DATABASE_URL is not set.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { insertBot, putGrant, updateBot } from "../bots/store.js";
import { skillsPart } from "../runs/prompt.js";
import { type ExecResult } from "../sandbox/backend.js";
import {
  deliverSkills,
  forgetCopiedSkills,
  packagesScript,
} from "../sandbox/skill-delivery.js";
import { ServiceError } from "../services.js";
import {
  frontMatter,
  loadSkills,
  registerSkills,
  SkillError,
  skillPackages,
  SKILLS_DIR_DEFAULT,
  type Skill,
} from "./catalog.js";

const run = promisify(execFile);
const HELPER_FILE = resolve(
  import.meta.dirname,
  "../../../../sandbox-image/helper/brokk-sandbox.mjs",
);

function localExec(dir: string, seen: string[] = []) {
  return async (_id: string, command: string): Promise<ExecResult> => {
    const [, sub, flag, input] = command.split(" ");
    seen.push(sub ?? "");
    // The package step (a shell script) is checked in its own test; here it
    // answers as an image that has every package already.
    if (sub === "shell")
      return {
        exitCode: 0,
        stdout: `${JSON.stringify({ exitCode: 0, stdout: "BROKK_DEPS_OK\n", stderr: "", timedOut: false })}\n`,
        stderr: "",
        timedOut: false,
      };
    const { stdout } = await run(
      process.execPath,
      [HELPER_FILE, sub ?? "", flag ?? "", input ?? ""],
      { env: { ...process.env, BROKK_FILES_DIR: dir } },
    );
    return { exitCode: 0, stdout, stderr: "", timedOut: false };
  };
}

describe("the skill catalog", () => {
  it("loads the repository's skills with their files", async () => {
    const skills = await loadSkills(SKILLS_DIR_DEFAULT);
    const a = skills.find((s) => s.name === "activity-analysis");
    expect(a).toMatchObject({
      title: "Activity analysis",
      requiresSandbox: true,
    });
    expect(a?.files.map((f) => f.path).sort()).toEqual([
      "SKILL.md",
      "activity.py",
    ]);
    expect(a?.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(a?.packages).toEqual({
      python: ["lxml==6.1.3", "fitdecode==0.11.0", "matplotlib==3.11.2"],
      node: [],
    });
  });

  it("takes only pinned Python requirements and versioned npm packages, and quotes them in the install script", () => {
    expect(
      skillPackages("x", {
        python: "gpxpy==1.6.2, pandas[performance]>=3.1",
        node: "@scope/a-b@1.2.3, ms@2.1.3",
      }),
    ).toEqual({
      python: ["gpxpy==1.6.2", "pandas[performance]>=3.1"],
      node: ["@scope/a-b@1.2.3", "ms@2.1.3"],
    });
    for (const bad of ["gpxpy", "gpxpy==1; rm -rf /", "$(id)==1", "a==1 b"])
      expect(() => skillPackages("x", { python: bad })).toThrow(SkillError);
    for (const bad of ["ms", "ms@latest", "ms@1;id", "../x@1"])
      expect(() => skillPackages("x", { node: bad })).toThrow(SkillError);
    expect(packagesScript({ python: [], node: [] })).toBeUndefined();
    const script =
      packagesScript({ python: ["gpxpy==1.6.2"], node: ["ms@2.1.3"] }) ?? "";
    expect(script).toContain("'gpxpy==1.6.2'");
    expect(script).toContain("'ms@2.1.3'");
    expect(script).toContain(`--target "$D/python"`);
    expect(script).toContain(`--prefix "$D/node"`);
  });

  it("reads front matter and refuses a folder whose name does not match", async () => {
    expect(frontMatter("---\nname: x\ntitle: 'X y'\n---\nbody")).toEqual({
      name: "x",
      title: "X y",
    });
    const dir = await mkdtemp(join(tmpdir(), "brokk-skills-"));
    try {
      await mkdir(join(dir, "good"));
      await writeFile(
        join(dir, "good", "SKILL.md"),
        "---\nname: other\ntitle: T\ndescription: D\nrequires: sandbox\n---\n",
      );
      await expect(loadSkills(dir)).rejects.toThrow(/name must match/);
      await expect(loadSkills(join(dir, "none"))).resolves.toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";

describe.skipIf(!adminUrl)("skills on PostgreSQL", () => {
  const database = `brokk_coretest_skills_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;
  let skills: Skill[];

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 2 });
    skills = await loadSkills(SKILLS_DIR_DEFAULT);
    await registerSkills(core.sql, skills);
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  const newBot = () =>
    insertBot(core.sql, {
      name: `s${randomBytes(3).toString("hex")}`,
      instructions: "x",
    });

  it("grants a skill only with the shell, and keeps the shell while it is held", async () => {
    const [row] = await core.sql<{ requires_sandbox: boolean }[]>`
      select requires_sandbox from integrations where name = 'activity-analysis'`;
    expect(row?.requires_sandbox).toBe(true);
    const bot = await newBot();
    await expect(
      core.sql.begin((q) =>
        putGrant(q, bot, "activity-analysis", { capabilities: ["use"] }),
      ),
    ).rejects.toMatchObject({
      code: "needs_shell",
      field: "activity-analysis",
    });

    await updateBot(core.sql, bot, { toolGrants: ["shell"] });
    await core.sql.begin((q) =>
      putGrant(q, bot, "activity-analysis", { capabilities: ["use"] }),
    );
    const off = updateBot(core.sql, bot, { toolGrants: [] });
    await expect(off).rejects.toBeInstanceOf(ServiceError);
    await expect(off).rejects.toMatchObject({
      code: "sandbox_in_use",
      field: "activity-analysis",
    });

    // Removing the skill first lets the shell go.
    await core.sql.begin((q) =>
      putGrant(q, bot, "activity-analysis", { capabilities: [] }),
    );
    await updateBot(core.sql, bot, { toolGrants: [] });
  });

  it("names the held skills in the prompt and copies each into the sandbox once", async () => {
    const bot = await newBot();
    expect(await skillsPart(core.sql, bot, skills)).toBeUndefined();
    await updateBot(core.sql, bot, { toolGrants: ["shell"] });
    await core.sql.begin((q) =>
      putGrant(q, bot, "activity-analysis", { capabilities: ["use"] }),
    );
    const part = await skillsPart(core.sql, bot, skills);
    expect(part).toContain("activity-analysis (Activity analysis)");
    expect(part).toContain("skills/<name>/SKILL.md");

    const dir = await mkdtemp(join(tmpdir(), "brokk-skillfiles-"));
    try {
      forgetCopiedSkills();
      const seen: string[] = [];
      expect(
        await deliverSkills(
          core.sql,
          localExec(dir, seen),
          bot,
          "sbx-1",
          skills,
        ),
      ).toBe(1);
      const skill = skills.find((s) => s.name === "activity-analysis");
      for (const f of skill?.files ?? [])
        expect(
          await readFile(join(dir, "skills", "activity-analysis", f.path)),
        ).toEqual(f.bytes);
      // Already there: nothing is sent again to the same sandbox.
      const before = seen.length;
      expect(
        await deliverSkills(
          core.sql,
          localExec(dir, seen),
          bot,
          "sbx-1",
          skills,
        ),
      ).toBe(0);
      expect(seen.length).toBe(before);
      // A new sandbox gets it again.
      expect(
        await deliverSkills(
          core.sql,
          localExec(dir, seen),
          bot,
          "sbx-2",
          skills,
        ),
      ).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
