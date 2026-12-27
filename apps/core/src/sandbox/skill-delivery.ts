// Copies the skills a bot holds into its sandbox (files/skills/<name>/),
// just before the bot's next sandbox command, with the helper's `put`. A
// skill is copied again when its files change (its hash) or the sandbox is
// new; what was copied is remembered per sandbox in this process only, so
// after a restart the folders are simply written again.

import { errorType, getLogger } from "@brokk/telemetry";
import type { Sql } from "postgres";
import { helperCommand } from "./backend.js";
import { filePieces, type Exec } from "./files.js";
import { helperResult } from "./tool-call.js";
import type { Skill, SkillPackages } from "../skills/catalog.js";

/** Where missing skill packages go: on the bot's volume, kept across starts. */
export const DEPS_DIR = "/home/desktop/data/.deps";
const DEPS_OK = "BROKK_DEPS_OK";

const CHECK_PYTHON = `import sys,re,importlib.metadata as m
out=[]
for r in sys.argv[1:]:
    n,op,v=re.match(r"([A-Za-z0-9._-]+)(?:\\[[^\\]]*\\])?(==|>=|~=)(.+)$",r).groups()
    try:
        have=m.version(n)
    except m.PackageNotFoundError:
        out.append(r)
        continue
    if op=="==" and have!=v:
        out.append(r)
print(" ".join(out))`;

const CHECK_NODE = `const out=[];for(const p of process.argv.slice(1)){const i=p.lastIndexOf("@");const n=p.slice(0,i),v=p.slice(i+1);try{const j=require(require.resolve(n+"/package.json",{paths:[process.env.NODE_PATH||"."]}));if(/^[0-9]/.test(v)&&j.version!==v)out.push(p)}catch{out.push(p)}}console.log(out.join(" "))`;

/**
 * The shell script that installs a skill's missing packages: those not
 * already there (the sandbox image bundles some) go into DEPS_DIR, which
 * the helper puts on PYTHONPATH and NODE_PATH. Every package was checked
 * against a strict pattern (catalog.ts), and each is single-quoted.
 */
export function packagesScript(p: SkillPackages): string | undefined {
  if (p.python.length === 0 && p.node.length === 0) return undefined;
  const q = (xs: string[]) => xs.map((x) => `'${x}'`).join(" ");
  const lines = ["set -e", `D=${DEPS_DIR}`, 'mkdir -p "$D/python" "$D/node"'];
  if (p.python.length)
    lines.push(
      `missing=$(python3 -c '${CHECK_PYTHON}' ${q(p.python)})`,
      'if [ -n "$missing" ]; then python3 -m pip install --quiet --no-input --no-cache-dir --disable-pip-version-check --target "$D/python" $missing; fi',
    );
  if (p.node.length)
    lines.push(
      `missing=$(node -e '${CHECK_NODE}' ${q(p.node)})`,
      'if [ -n "$missing" ]; then npm install --silent --no-audit --no-fund --prefix "$D/node" $missing; fi',
    );
  lines.push(`echo ${DEPS_OK}`);
  return lines.join("\n");
}

const log = getLogger("sandbox");

/** backend id -> skill name -> hash copied. */
const copied = new Map<string, Map<string, string>>();

/** Tests: forget what was copied. */
export function forgetCopiedSkills(): void {
  copied.clear();
}

export async function deliverSkills(
  sql: Sql,
  exec: Exec,
  botId: string,
  backendId: string,
  catalog: readonly Skill[],
): Promise<number> {
  if (catalog.length === 0) return 0;
  const held = await sql<{ integration: string }[]>`
    select integration from bot_integration_grants
    where bot_id = ${botId} and 'use' = any(capabilities)`;
  const names = new Set(held.map((h) => h.integration));
  let done = copied.get(backendId);
  if (!done) {
    done = new Map();
    copied.set(backendId, done);
  }
  let n = 0;
  for (const s of catalog) {
    if (!names.has(s.name) || done.get(s.name) === s.hash) continue;
    try {
      for (const f of s.files) {
        const parts = f.path.split("/");
        const name = parts.pop() ?? "";
        const dir = ["skills", s.name, ...parts].join("/");
        for (const piece of filePieces(name, f.bytes)) {
          const r = await exec(
            backendId,
            helperCommand("put", { ...piece, dir }),
            30_000,
          );
          if (r.timedOut) throw new Error("timeout");
          helperResult(r.stdout);
        }
      }
      const script = packagesScript(s.packages);
      if (script) {
        const r = await exec(
          backendId,
          helperCommand("shell", {
            command: script,
            timeoutSeconds: 300,
            maxChars: 4000,
          }),
          310_000,
        );
        const out = helperResult(r.stdout);
        if (out["exitCode"] !== 0 || !String(out["stdout"]).includes(DEPS_OK))
          throw new Error("packages");
      }
      done.set(s.name, s.hash);
      n++;
    } catch (err) {
      log.warn("sandbox.skill_delivery_failed", {
        "bot.id": botId,
        "error.type": errorType(err),
      });
    }
  }
  if (n > 0)
    log.info("sandbox.skills_delivered", { "bot.id": botId, count: n });
  return n;
}
