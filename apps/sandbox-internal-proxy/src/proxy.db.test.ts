// The internal proxy against the real view on PostgreSQL 17 (migration 0008):
// a running sandbox's token for a listed hostname is accepted, a stopped
// sandbox's token is refused (407), and a saved list change applies to the
// next CONNECT. The proxy reads through a role made for this test file with
// exactly brokk_home_proxy's right (select on home_proxy_access), so the
// server-wide restricted accounts are not touched.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.
import { randomBytes } from "node:crypto";
import { duplexPair } from "node:stream";
import { runMigrations } from "@brokk/db";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dbLookup, hashToken } from "./access.js";
import { createInternalProxy } from "./proxy.js";
import {
  TOKEN,
  OTHER_TOKEN,
  basic,
  echoDial,
  readUntil,
} from "./test-support.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";

describe.skipIf(!adminUrl)("internal proxy on PostgreSQL 17", () => {
  const suffix = randomBytes(4).toString("hex");
  const database = `brokk_hp_test_${suffix}`;
  const role = `home_proxy_db_test_${suffix}`;
  const rolePassword = randomBytes(16).toString("hex");
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let reader: postgres.Sql;
  let botId: string;

  beforeAll(async () => {
    admin = postgres(adminUrl, { max: 1, onnotice: () => {} });
    await admin.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    owner = postgres(u.toString(), { max: 2, onnotice: () => {} });
    await owner.unsafe(
      `create role ${role} with login password '${rolePassword}'`,
    );
    await owner.unsafe(`grant usage on schema public to ${role}`);
    await owner.unsafe(`grant select on home_proxy_access to ${role}`);
    const r = new URL(u.toString());
    r.username = role;
    r.password = rolePassword;
    reader = postgres(r.toString(), { max: 2, onnotice: () => {} });
    const [bot] = await owner<{ id: string }[]>`
      insert into bots (name, instructions, home_access, user_id)
      values ('hp-test', 'x', '{home.example.test}', '00000000-0000-4000-8000-000000000001') returning id`;
    botId = (bot as { id: string }).id;
    await owner`
      insert into sandboxes (bot_id, claim_name, claim_state, status, token_hash)
      values (${botId}, ${"bot-" + botId}, 'present', 'ready', ${hashToken(TOKEN)})`;
  }, 60_000);

  afterAll(async () => {
    await reader?.end({ timeout: 5 });
    await owner?.end({ timeout: 5 });
    await admin?.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.unsafe(`drop role if exists ${role}`);
    await admin?.end({ timeout: 5 });
  });

  async function connect(target: string, token: string) {
    const proxy = createInternalProxy({
      lookup: dbLookup(reader),
      upstream: { host: "traefik.example.test", port: 443 },
      dial: echoDial().dial,
    });
    const [client, peer] = duplexPair();
    const done = proxy.connect(
      { url: target, headers: { "proxy-authorization": basic(token) } },
      client,
      Buffer.alloc(0),
    );
    const head = await readUntil(peer, /\r\n\r\n/);
    await done;
    client.destroy();
    return head;
  }

  it("the test role can read the view and is refused on the tables", async () => {
    await expect(reader`select * from sandboxes`).rejects.toMatchObject({
      code: "42501",
    });
    await expect(reader`select * from bots`).rejects.toMatchObject({
      code: "42501",
    });
  });

  it("accepts a running sandbox's token for a listed hostname, refuses others", async () => {
    expect(await connect("home.example.test:443", TOKEN)).toMatch(/ 200 /);
    expect(await connect("nas.example.test:443", TOKEN)).toMatch(/ 403 /);
    expect(await connect("home.example.test:443", OTHER_TOKEN)).toMatch(
      / 407 /,
    );
  });

  it("applies a saved list change to the next CONNECT", async () => {
    await owner`update bots set home_access = '{home.example.test,nas.example.test}' where id = ${botId}`;
    expect(await connect("nas.example.test:443", TOKEN)).toMatch(/ 200 /);
    await owner`update bots set home_access = '{}' where id = ${botId}`;
    expect(await connect("home.example.test:443", TOKEN)).toMatch(/ 403 /);
    await owner`update bots set home_access = '{home.example.test}' where id = ${botId}`;
  });

  it("refuses a stopped sandbox's token (407), and a starting one's is accepted", async () => {
    await owner`update sandboxes set status = 'stopped' where bot_id = ${botId}`;
    expect(await connect("home.example.test:443", TOKEN)).toMatch(/ 407 /);
    await owner`update sandboxes set status = 'starting' where bot_id = ${botId}`;
    expect(await connect("home.example.test:443", TOKEN)).toMatch(/ 200 /);
  });
});
