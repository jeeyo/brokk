// Real-model evaluations: alert judgement (Phase 3 addendum, "Real-model
// evaluation: alert judgement") and Thai dates (Phase 5 addendum,
// "Real-model evaluation: Thai dates").
//
// Suite `alerts` (the default, `node test/eval/run.ts` or `... alerts`):
// For each invented chat in test/eval/alerts/: a fresh `butler` (seeded
// from bots/butler/instructions.md, with its watch), the chat written as LINE
// events (built with the LINE fake's toNewEvent), one check of the watch whose
// decision model says yes to every message, so what is judged is butler
// itself, and one watch run through brokk-core's worker and tool server and brokk-harness
// (the real OpenCode 2.3.0) against the real model server. Records whether
// the run called alert_raise successfully.
//
// Sends the invented chats to the model server. Runs only with the owner's
// agreement:
//
//   pnpm -r build
//   BROKK_EVAL_REAL_MODEL=1 \
//   BROKK_EVAL_MODEL_URL=<model server, ending in /v1> \
//   BROKK_EVAL_DATABASE_URL=<a PostgreSQL superuser address; a scratch database is made> \
//   node test/eval/run.ts
//
// Optional: BROKK_EVAL_MODEL_NAME (default qwen4_35b-a3b-vision),
// BROKK_EVAL_MODEL_CONTEXT (default 131072).
// Needs `opencode` 2.3.0 on the path and local ports.
//
// Output: test/eval/results/alerts-<date>.json with, per chat, the id,
// expected, actual, run duration and token counts. No chat text. The pass
// mark (17 of 20) counts only when every chat's label is confirmed by the
// owner (`confirmedByOwner: true` in its file).
//
// Suite `dates` (`node test/eval/run.ts dates`): each chat in
// test/eval/dates/ is played to `butler` the same way, with the
// in-process CalDAV double standing in for brokk-caldav. The first
// propose_action the run made (whatever its outcome) is read, and its date
// (and time, when `expected.time` is set) in Asia/Bangkok is compared with
// `expected`. No proposal is a miss. Output
// test/eval/results/dates-<date>.json with id, expected, actual, duration
// and tokens; no chat text. Pass: at least 18 of 20, counted only when the
// owner confirmed every expected answer.

import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDb,
  insertEvents,
  runMigrations,
} from "../../packages/db/dist/index.js";
import {
  loadConfig as harnessConfig,
  startHarness,
} from "../../apps/harness/dist/index.js";
import { toNewEvent } from "../fakes/line-fake.ts";
import { seedButler } from "../../apps/core/dist/bots/seed.js";
import { WatchChecker } from "../../apps/core/dist/watches/checker.js";
import { setWatchAccess } from "../../apps/core/dist/watches/access.js";
import { noWatchInstruments } from "../../apps/core/dist/observe/watch-instruments.js";
import { LINE_DECLARATION } from "../../packages/integration-api/dist/index.js";
import { RUNS_DEFAULTS } from "../../apps/core/dist/config.js";
import { createHarnessClient } from "../../apps/core/dist/harness/client.js";
import { createToolServer } from "../../apps/core/dist/harness/tool-server.js";
import { dbHeartbeatReader } from "../../apps/core/dist/integrations/connection.js";
import { dbGrantReader } from "../../apps/core/dist/integrations/grants.js";
import { LineQueries } from "../../apps/core/dist/integrations/line-queries.js";
import { noRunInstruments } from "../../apps/core/dist/observe/instruments.js";
import { RunEventBus } from "../../apps/core/dist/runs/events.js";
import { RunWorker } from "../../apps/core/dist/runs/worker.js";
import { CaldavDouble } from "../../apps/core/dist/requests/caldav-double.js";
import { localTime } from "../../apps/core/dist/requests/dates.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");

const suite = process.argv[2] ?? "alerts";
if (suite !== "alerts" && suite !== "dates") {
  process.stderr.write("Usage: node test/eval/run.ts [alerts|dates]\n");
  process.exit(2);
}

interface DateChat {
  id: string;
  chatName: string;
  ownerName: string;
  messages: {
    sender: string;
    text: string;
    sentAt: string;
    fromOwner: boolean;
  }[];
  phrase: string;
  expected: { date: string; time: string | null };
  why: string;
  confirmedByOwner?: boolean;
}

interface EvalChat {
  id: string;
  chatName: string;
  ownerName: string;
  messages: {
    sender: string;
    text: string | null;
    sentAt: string;
    mentionsOwner: boolean;
    kind?: string;
  }[];
  expected: "alert" | "no_alert";
  why: string;
  confirmedByOwner?: boolean;
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

if (process.env["BROKK_EVAL_REAL_MODEL"] !== "1") {
  fail(
    `This sends the invented chats in test/eval/${suite}/ to the real model server.\n` +
      "Run it only with the owner's agreement, with BROKK_EVAL_REAL_MODEL=1.",
  );
}
const modelUrl =
  process.env["BROKK_EVAL_MODEL_URL"] ??
  fail("BROKK_EVAL_MODEL_URL is not set");
const adminUrl =
  process.env["BROKK_EVAL_DATABASE_URL"] ??
  fail("BROKK_EVAL_DATABASE_URL is not set");
const modelName =
  process.env["BROKK_EVAL_MODEL_NAME"] ?? "qwen4_35b-a3b-vision";

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

const files: unknown[] = [];
for (const f of (await readdir(join(HERE, suite)))
  .filter((x) => /^\d\d\.json$/.test(x))
  .sort()) {
  files.push(JSON.parse(await readFile(join(HERE, suite, f), "utf8")));
}
const chats = suite === "alerts" ? (files as EvalChat[]) : [];
const dateChats = suite === "dates" ? (files as DateChat[]) : [];
const instructions = await readFile(
  join(ROOT, "bots", "butler", "instructions.md"),
  "utf8",
);

const database = `brokk_eval_${randomBytes(4).toString("hex")}`;
const admin = createDb(adminUrl, { max: 1 });
await admin.sql.unsafe(`create database ${database}`);
const u = new URL(adminUrl);
u.pathname = `/${database}`;
await runMigrations(u.toString());
const core = createDb(u.toString(), { max: 6, applicationName: "brokk-eval" });

const password = randomBytes(16).toString("hex");
const workspaceToken = randomBytes(32).toString("hex");
const config = {
  ...RUNS_DEFAULTS,
  harnessUrl: "",
  harnessPassword: password,
  workspaceUrl: "",
  workspaceToken,
  toolServerUrl: "",
  timeZone: "Asia/Bangkok",
};
const grants = dbGrantReader(core.sql);
const ctx = {
  sql: core.sql,
  config,
  heartbeats: dbHeartbeatReader(core.sql),
  grants,
  line: new LineQueries({ sql: core.sql, grants }),
  integrations: () => (suite === "dates" ? ["line", "caldav"] : ["line"]),
  instruments: noRunInstruments,
  bus: new RunEventBus(),
  // The dates suite: proposals are checked against the in-process double.
  caldav: new CaldavDouble().access(),
};
const tools = createToolServer(ctx);
const toolsServer = await tools.listen(0, "127.0.0.1");
config.toolServerUrl = `http://127.0.0.1:${(toolsServer.address() as { port: number }).port}/mcp`;
const workDir = await mkdtemp(join(tmpdir(), "brokk-eval-"));
const harness = await startHarness(
  harnessConfig({
    BROKK_MODEL_URL: modelUrl,
    BROKK_MODEL_NAME: modelName,
    // As on the cluster (harness.yaml), not the harness's default.
    BROKK_MODEL_CONTEXT: process.env["BROKK_EVAL_MODEL_CONTEXT"] ?? "131072",
    BROKK_TOOL_SERVER_URL: config.toolServerUrl,
    OPENCODE_PASSWORD: password,
    BROKK_HARNESS_WORKSPACE_TOKEN: workspaceToken,
    BROKK_HARNESS_WORK_DIR: join(workDir, "work"),
    BROKK_HARNESS_OPENCODE_HOME: join(workDir, "work", "home"),
    BROKK_HARNESS_OPENCODE_PORT: String(await freePort()),
    BROKK_HARNESS_WORKSPACE_PORT: "0",
    BROKK_HARNESS_HOST: "127.0.0.1",
  }),
);
const worker = new RunWorker({
  ...ctx,
  harness: createHarnessClient({
    baseUrl: harness.opencodeUrl,
    password,
    workspaceUrl: harness.workspaceUrl,
    workspaceToken,
    toolServerUrl: config.toolServerUrl,
  }),
  toolServer: tools,
});

const access = {
  names: () => ["line"],
  declaration: (name: string) =>
    name === "line" ? LINE_DECLARATION : undefined,
  // The check-in: the messages are in the database already.
  read: async () => ({ stored: 0 }),
};
setWatchAccess(access);
const checker = new WatchChecker({
  sql: core.sql,
  access,
  model: { ask: async () => 1 },
  instruments: noWatchInstruments,
  timeZone: config.timeZone,
  itemsPerCheck: 100,
});

/** A fresh butler for a chat whose owner has this name, its watch due at any hour. */
async function freshButler(ownerName: string): Promise<void> {
  await core.sql`truncate bots, events, heartbeats, platform_state, calendar_items cascade`;
  await core.sql`update users set display_name = ${ownerName}`;
  await seedButler(core.sql, instructions, { watches: true });
  await core.sql`update timers set enabled = false`;
  await core.sql`update watches set hours = null`;
}

interface Result {
  id: string;
  expected: string;
  actual: "alert" | "no_alert" | "run_failed";
  durationMs: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
}
const results: Result[] = [];

interface DateResult {
  id: string;
  expected: { date: string; time: string | null };
  actual: { date: string; time: string | null } | null;
  match: boolean;
  durationMs: number | null;
  tokensIn: number | null;
  tokensOut: number | null;
}
const dateResults: DateResult[] = [];

/** The date and time in Asia/Bangkok of the first propose_action's fields. */
function proposedDate(
  args: unknown,
): { date: string; time: string | null } | null {
  const fields = (args as { fields?: Record<string, unknown> } | null)?.fields;
  if (!fields) return null;
  const day = fields["startDate"] ?? fields["dueDate"];
  if (typeof day === "string") return { date: day, time: null };
  const at = fields["start"] ?? fields["due"];
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) return null;
  const t = localTime(new Date(at), "Asia/Bangkok");
  const two = (n: number) => String(n).padStart(2, "0");
  return {
    date: `${t.year}-${two(t.month)}-${two(t.day)}`,
    time: `${two(t.hour)}:${two(t.minute)}`,
  };
}

try {
  for (const chat of dateChats) {
    await freshButler(chat.ownerName);
    const chatId = `eval-${chat.id}`;
    await insertEvents(
      core.db,
      chat.messages.map((m, i) =>
        toNewEvent({
          externalId: `eval-${chat.id}-${i + 1}`,
          chatId,
          chatKind: "group",
          chatName: chat.chatName,
          senderId: `sender-${m.sender}`,
          senderName: m.sender,
          kind: "text",
          body: m.text,
          sentAt: m.sentAt,
          fromOwner: m.fromOwner,
          mentionsOwner: false,
        }),
      ),
    );
    await checker.tick();
    await worker.tick();
    const run = (
      await core.sql<
        {
          id: string;
          started_at: string | null;
          ended_at: string | null;
          tokens_in: number | null;
          tokens_out: number | null;
        }[]
      >`select id, started_at, ended_at, tokens_in, tokens_out from runs where origin = 'watch' order by queued_at desc limit 1`
    )[0];
    const call = run
      ? (
          await core.sql<{ arguments: unknown }[]>`
            select arguments from run_tool_calls where run_id = ${run.id} and tool = 'propose_action'
            order by started_at, id limit 1`
        )[0]
      : undefined;
    const actual = call ? proposedDate(call.arguments) : null;
    const match =
      actual !== null &&
      actual.date === chat.expected.date &&
      (chat.expected.time === null || actual.time === chat.expected.time);
    dateResults.push({
      id: chat.id,
      expected: chat.expected,
      actual,
      match,
      durationMs:
        run?.started_at && run.ended_at
          ? new Date(run.ended_at).getTime() -
            new Date(run.started_at).getTime()
          : null,
      tokensIn: run?.tokens_in ?? null,
      tokensOut: run?.tokens_out ?? null,
    });
    process.stdout.write(
      `${chat.id}: expected ${chat.expected.date}${chat.expected.time ? ` ${chat.expected.time}` : ""}, actual ${actual ? `${actual.date}${actual.time ? ` ${actual.time}` : ""}` : "none"}\n`,
    );
  }
  for (const chat of chats) {
    await freshButler(chat.ownerName);
    const chatId = `eval-${chat.id}`;
    await insertEvents(
      core.db,
      chat.messages.map((m, i) =>
        toNewEvent({
          externalId: `eval-${chat.id}-${i + 1}`,
          chatId,
          chatKind: "group",
          chatName: chat.chatName,
          senderId: `sender-${m.sender}`,
          senderName: m.sender,
          kind: (m.kind ?? "text") as "text",
          body: m.text,
          sentAt: m.sentAt,
          fromOwner: m.sender === chat.ownerName,
          mentionsOwner: m.mentionsOwner,
        }),
      ),
    );
    await checker.tick();
    await worker.tick();
    const run = (
      await core.sql<
        {
          id: string;
          status: string;
          started_at: string | null;
          ended_at: string | null;
          tokens_in: number | null;
          tokens_out: number | null;
        }[]
      >`select id, status, started_at, ended_at, tokens_in, tokens_out from runs where origin = 'watch' order by queued_at desc limit 1`
    )[0];
    // No run: nothing in the chat could wake butler (a picture alone).
    let actual: Result["actual"] = run ? "run_failed" : "no_alert";
    if (run && run.status === "succeeded") {
      const raised = await core.sql`
        select 1 from run_tool_calls where run_id = ${run.id} and tool = 'alert_raise' and outcome = 'ok'`;
      actual = raised.length > 0 ? "alert" : "no_alert";
    }
    results.push({
      id: chat.id,
      expected: chat.expected,
      actual,
      durationMs:
        run?.started_at && run.ended_at
          ? new Date(run.ended_at).getTime() -
            new Date(run.started_at).getTime()
          : null,
      tokensIn: run?.tokens_in ?? null,
      tokensOut: run?.tokens_out ?? null,
    });
    process.stdout.write(
      `${chat.id}: expected ${chat.expected}, actual ${actual}\n`,
    );
  }
} finally {
  await harness.close();
  await new Promise<void>((r) => toolsServer.close(() => r()));
  await core.close();
  await admin.sql.unsafe(`drop database if exists ${database} with (force)`);
  await admin.close();
  await rm(workDir, { recursive: true, force: true });
}

if (suite === "dates") {
  const right = dateResults.filter((r) => r.match).length;
  const confirmedDates = dateChats.every((c) => c.confirmedByOwner === true);
  const day = new Date().toISOString().slice(0, 10);
  await mkdir(join(HERE, "results"), { recursive: true });
  await writeFile(
    join(HERE, "results", `dates-${day}.json`),
    `${JSON.stringify({ date: day, model: modelName, right, of: dateResults.length, answersConfirmed: confirmedDates, results: dateResults }, null, 2)}\n`,
  );
  process.stdout.write(`resolved ${right} of ${dateResults.length}\n`);
  if (!confirmedDates) {
    process.stdout.write(
      "answers not yet confirmed by the owner: no pass or fail is reported\n",
    );
  } else {
    process.stdout.write(
      right >= 18
        ? "PASS (at least 18 of 20)\n"
        : "FAIL (fewer than 18 of 20)\n",
    );
    process.exitCode = right >= 18 ? 0 : 1;
  }
  process.exit();
}

const agree = results.filter((r) => r.actual === r.expected).length;
const confirmed = chats.every((c) => c.confirmedByOwner === true);
const date = new Date().toISOString().slice(0, 10);
await mkdir(join(HERE, "results"), { recursive: true });
await writeFile(
  join(HERE, "results", `alerts-${date}.json`),
  `${JSON.stringify({ date, model: modelName, agree, of: results.length, labelsConfirmed: confirmed, results }, null, 2)}\n`,
);
process.stdout.write(`agreement ${agree} of ${results.length}\n`);
if (!confirmed) {
  process.stdout.write(
    "labels not yet confirmed by the owner: no pass or fail is reported\n",
  );
} else {
  process.stdout.write(
    agree >= 17 ? "PASS (at least 17 of 20)\n" : "FAIL (fewer than 17 of 20)\n",
  );
  process.exitCode = agree >= 17 ? 0 : 1;
}
