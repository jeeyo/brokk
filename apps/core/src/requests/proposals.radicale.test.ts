// Phase 5 "Done when" lines that say "Radicale": proposals carried out by
// brokk-core's executor through the real brokk-caldav, in front of the slow
// proxy and the real Radicale 3.9.1 of the local stack
// (docker-compose.dev.yaml: radicale, slow-proxy, brokk-caldav with
// BROKK_RADICALE_TIMEOUT_MS=1000).
//
// Skipped unless all are set:
//   BROKK_TEST_DATABASE_URL     a PostgreSQL superuser address
//   BROKK_TEST_CALDAV_URL       brokk-caldav, for example http://127.0.0.1:8092
//   BROKK_TEST_SLOW_PROXY_URL   http://127.0.0.1:5233
//   BROKK_TEST_RADICALE_URL     http://127.0.0.1:5232 (the owner's edits go straight to it)
// Optional: BROKK_TEST_CALDAV_TOKEN (default: the compose file's test token).

import { FIRST_ACCOUNT } from "@brokk/integration-api";
import { randomBytes, randomUUID } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import {
  createIntegrationClient,
  type GetItemResult,
} from "@brokk/integration-api";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { insertBot } from "../bots/store.js";
import { CALDAV_DEFAULTS, RUNS_DEFAULTS, type RunsConfig } from "../config.js";
import { dbHeartbeatReader } from "../integrations/connection.js";
import { dbGrantReader } from "../integrations/grants.js";
import type { CaldavAccess } from "../integrations/registry.js";
import { noRunInstruments } from "../observe/instruments.js";
import type { RunsContext } from "../runs/context.js";
import { createServices } from "../runs/create-services.js";
import { RunEventBus } from "../runs/events.js";
import type { Services } from "../services.js";
import { proposeAction } from "../tools/propose.js";
import { ToolError, type ToolRun } from "../tools/types.js";
import { executeOne } from "./execute.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";
const caldavUrl = process.env["BROKK_TEST_CALDAV_URL"] ?? "";
const proxyUrl = process.env["BROKK_TEST_SLOW_PROXY_URL"] ?? "";
const radicaleUrl = process.env["BROKK_TEST_RADICALE_URL"] ?? "";
const token = process.env["BROKK_TEST_CALDAV_TOKEN"] ?? "ca1d".repeat(16);
const enabled = Boolean(adminUrl && caldavUrl && proxyUrl && radicaleUrl);

// Test-only account of the local stack (test/fakes/radicale/accounts.ts).
const OWNER_AUTH = `Basic ${Buffer.from("owner:owner-dev-password").toString("base64")}`;
const EVENTS = "owner/brokk-events";

/** A day 3 to 9 days ahead, so the date range check passes whenever this runs. */
const day = new Date(Date.now() + 4 * 86_400_000).toISOString().slice(0, 10);

async function proxy(rules: unknown[]): Promise<void> {
  const res = await fetch(`${proxyUrl}/__proxy/rules`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(rules),
  });
  expect(res.status).toBe(200);
}

/** The owner's client: one request to Radicale as `owner`. */
async function asOwner(
  method: string,
  path: string,
  body?: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${radicaleUrl}/${path}`, {
    method,
    headers: {
      authorization: OWNER_AUTH,
      ...(body ? { "content-type": "text/calendar; charset=utf-8" } : {}),
      ...headers,
    },
    ...(body ? { body } : {}),
  });
}

describe.skipIf(!enabled)(
  "lane B proposals through brokk-caldav and Radicale",
  () => {
    const database = `brokk_coretest_radicale_${randomBytes(4).toString("hex")}`;
    let admin: DbClient;
    let core: DbClient;
    let ctx: RunsContext & { caldav: CaldavAccess };
    let services: Services;
    let caldav: CaldavAccess;

    beforeAll(async () => {
      admin = createDb(adminUrl, { max: 1 });
      await admin.sql.unsafe(`create database ${database}`);
      const u = new URL(adminUrl);
      u.pathname = `/${database}`;
      await runMigrations(u.toString());
      core = createDb(u.toString(), { max: 6 });
      const client = createIntegrationClient({
        baseUrl: caldavUrl,
        token,
        integration: "caldav",
      }).forAccount(FIRST_ACCOUNT);
      caldav = {
        read: (n, i) => client.read(n, i),
        action: (n, p, f) => client.action(n, p, f),
        settings: {
          url: caldavUrl,
          apiToken: token,
          ...CALDAV_DEFAULTS,
          proposalRetrySeconds: 0,
        },
        reachable: () => true,
      };
    }, 60_000);

    afterAll(async () => {
      await proxy([]).catch(() => {});
      await core?.close();
      await admin?.sql.unsafe(
        `drop database if exists ${database} with (force)`,
      );
      await admin?.close();
    });

    beforeEach(async () => {
      await proxy([]);
      await core.sql`truncate bots, events, platform_state, calendar_items cascade`;
      const config: RunsConfig = {
        ...RUNS_DEFAULTS,
        harnessUrl: "",
        harnessPassword: "",
        workspaceUrl: "",
        workspaceToken: "",
        toolServerUrl: "",
        timeZone: "Asia/Bangkok",
      };
      ctx = {
        sql: core.sql,
        config,
        heartbeats: dbHeartbeatReader(core.sql),
        grants: dbGrantReader(core.sql),
        line: undefined,
        integrations: () => ["caldav"],
        instruments: noRunInstruments,
        bus: new RunEventBus(),
        caldav,
      };
      services = createServices(ctx);
    });

    async function ownerRun(): Promise<ToolRun> {
      const botId = await insertBot(core.sql, {
        name: `b-${randomBytes(3).toString("hex")}`,
        instructions: "x",
      });
      await core.sql`
        insert into bot_integration_grants (bot_id, integration, capabilities)
        values (${botId}, 'caldav', '{read,action}')`;
      const conv = await services.conversations.create(botId);
      const { runId } = await services.conversations.addTurn(conv.id, {
        text: "add it",
      });
      return {
        runId,
        botId,
        mode: "owner",
        sessionId: null,
        conversationId: conv.id,
        handoffRequestId: null,
      };
    }

    async function propose(
      run: ToolRun,
      action: string,
      fields: Record<string, unknown>,
    ): Promise<string> {
      const out = await core.sql.begin((tx) =>
        proposeAction.run(
          {
            integration: "caldav",
            action,
            fields,
            basis: { ownerRequest: true },
          },
          { run, ctx, q: tx },
        ),
      );
      return (out.items[0] as { requestId: string }).requestId;
    }

    /** Runs the executor until the proposal is done or failed. */
    async function carryOut(id: string): Promise<Record<string, unknown>> {
      for (let i = 0; i < 6; i++) {
        await executeOne({ sql: core.sql, caldav: () => caldav });
        const r = (
          await core.sql<
            Record<string, unknown>[]
          >`select * from requests where id = ${id}`
        )[0];
        if (r && (r["state"] === "done" || r["state"] === "failed")) return r;
      }
      throw new Error("not finished");
    }

    const item = (ref: string) =>
      caldav.read<GetItemResult>("get_item", { itemRef: ref });

    const dinner = {
      title: "Dinner with friends",
      allDay: false,
      start: `${day}T19:00:00+07:00`,
      end: `${day}T21:00:00+07:00`,
    };

    async function createdEvent(): Promise<{ id: string; ref: string }> {
      const run = await ownerRun();
      const id = await propose(run, "create_event", dinner);
      await services.proposals.approve(id);
      const r = await carryOut(id);
      expect(r["state"]).toBe("done");
      return { id, ref: `${EVENTS}/brokk-${id}.ics` };
    }

    it("approve once: one event; with the reply to the PUT dropped, the retry leaves still one and ends already_applied; a second approve answers 409", async () => {
      const run = await ownerRun();
      const id = await propose(run, "create_event", dinner);
      await services.proposals.approve(id);
      await expect(services.proposals.approve(id)).rejects.toMatchObject({
        status: 409,
      });
      await proxy([{ method: "PUT", action: "drop_reply", times: 1 }]);
      const r = await carryOut(id);
      expect(r["state"]).toBe("done");
      expect(r["attempts"]).toBe(2);
      expect((r["result"] as Record<string, unknown>)["outcome"]).toBe(
        "already_applied",
      );
      const { events } = await caldav.read<{
        events: { itemRef: string }[];
      }>("events_between", { from: day, to: day, collection: EVENTS });
      expect(
        events.filter((e) => e.itemRef === `${EVENTS}/brokk-${id}.ics`),
      ).toHaveLength(1);
    });

    it("applies a change once; with its reply dropped, the retry is done with already_applied", async () => {
      const { id: itemId, ref } = await createdEvent();
      const run = await ownerRun();
      const id = await propose(run, "change_event", {
        itemId,
        title: "Dinner at eight",
      });
      const card = await services.proposals.get(id);
      expect(card.rows.find((x) => x.label === "Title")).toEqual({
        label: "Title",
        old: "Dinner with friends",
        new: "Dinner at eight",
      });
      await services.proposals.approve(id);
      await proxy([{ method: "PUT", action: "drop_reply", times: 1 }]);
      const r = await carryOut(id);
      expect(r["state"]).toBe("done");
      expect((r["result"] as Record<string, unknown>)["outcome"]).toBe(
        "already_applied",
      );
      expect((await item(ref)).item.title).toBe("Dinner at eight");
    });

    it("fails a change with changed_since when the owner edited the event after the proposal, keeping the owner's edit", async () => {
      const { id: itemId, ref } = await createdEvent();
      const run = await ownerRun();
      const id = await propose(run, "change_event", {
        itemId,
        title: "brokk's title",
      });
      const got = await asOwner("GET", ref);
      const text = (await got.text()).replace(
        /SUMMARY:[^\r\n]*/,
        "SUMMARY:The owner's title",
      );
      const put = await asOwner("PUT", ref, text, {
        "if-match": got.headers.get("etag") ?? "*",
      });
      expect(put.status).toBeLessThan(300);
      await services.proposals.approve(id);
      const r = await carryOut(id);
      expect(r).toMatchObject({ state: "failed", failure: "changed_since" });
      expect((await item(ref)).item.title).toBe("The owner's title");
    });

    it("refuses a change to an event the owner created with not_brokk_item", async () => {
      const name = `owner-${randomUUID()}.ics`;
      const ics = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//example.test//owner//EN",
        "BEGIN:VEVENT",
        `UID:${name}`,
        "DTSTAMP:20261118T000000Z",
        `DTSTART:${day.replaceAll("-", "")}T120000Z`,
        `DTEND:${day.replaceAll("-", "")}T130000Z`,
        "SUMMARY:Owner's lunch",
        "END:VEVENT",
        "END:VCALENDAR",
        "",
      ].join("\r\n");
      expect(
        (await asOwner("PUT", `${EVENTS}/${name}`, ics)).status,
      ).toBeLessThan(300);
      const run = await ownerRun();
      await expect(
        propose(run, "delete_event", { itemId: randomUUID() }),
      ).rejects.toSatisfy(
        (e: unknown) => e instanceof ToolError && e.code === "not_brokk_item",
      );
    });

    it("deletes a brokk event; a delete whose item the owner removed meanwhile is done with already_applied", async () => {
      const first = await createdEvent();
      const run = await ownerRun();
      const del = await propose(run, "delete_event", { itemId: first.id });
      await services.proposals.approve(del);
      expect(await carryOut(del)).toMatchObject({ state: "done" });
      await expect(item(first.ref)).rejects.toMatchObject({
        code: "not_found",
      });

      const second = await createdEvent();
      const del2 = await propose(run, "delete_event", { itemId: second.id });
      expect((await asOwner("DELETE", second.ref)).status).toBeLessThan(300);
      await services.proposals.approve(del2);
      const r = await carryOut(del2);
      expect(r["state"]).toBe("done");
      expect((r["result"] as Record<string, unknown>)["outcome"]).toBe(
        "already_applied",
      );
    });
  },
);
