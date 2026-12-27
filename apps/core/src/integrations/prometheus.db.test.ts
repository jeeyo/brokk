// Phase 12: each Prometheus instance is a row of `integrations`, upserted at
// start, read only; a grant on it survives the instance leaving the file;
// and an instance may not take a skill's name.
//
// Skipped when BROKK_TEST_DATABASE_URL (a superuser address) is not set.

import { randomBytes } from "node:crypto";
import { createDb, runMigrations, type DbClient } from "@brokk/db";
import { parseInstances } from "@brokk/integration-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { registerSkills } from "../skills/catalog.js";
import {
  InstanceNameTaken,
  registerPrometheusInstances,
} from "./prometheus.js";

const adminUrl = process.env["BROKK_TEST_DATABASE_URL"] ?? "";

const [WEATHER] = parseInstances([
  {
    name: "weather",
    title: "Weather",
    description: "Outdoor weather. Read only.",
    metricPrefixes: ["outdoor_"],
    locationLabel: "location",
    locations: { chatuchak: "Chatuchak, Bangkok" },
    signals: {
      temperature: {
        metric: "outdoor_temperature_celsius",
        unit: "°C",
        help: "Air temperature",
      },
    },
  },
]);

describe.skipIf(!adminUrl)("Prometheus instances in the database", () => {
  const database = `brokk_coretest_prom_${randomBytes(4).toString("hex")}`;
  let admin: DbClient;
  let core: DbClient;

  beforeAll(async () => {
    admin = createDb(adminUrl, { max: 1 });
    await admin.sql.unsafe(`create database ${database}`);
    const u = new URL(adminUrl);
    u.pathname = `/${database}`;
    await runMigrations(u.toString());
    core = createDb(u.toString(), { max: 2 });
  }, 60_000);

  afterAll(async () => {
    await core?.close();
    await admin?.sql.unsafe(`drop database if exists ${database} with (force)`);
    await admin?.close();
  });

  it("upserts a read-only row, again on every start", async () => {
    const instances = WEATHER ? [WEATHER] : [];
    await registerPrometheusInstances(core.sql, instances);
    await core.sql`update integrations set capabilities = '{read,action}' where name = 'weather'`;
    await registerPrometheusInstances(core.sql, instances);
    const rows = await core.sql<
      { capabilities: string[]; requires_sandbox: boolean }[]
    >`select capabilities, requires_sandbox from integrations where name = 'weather'`;
    expect(rows).toEqual([{ capabilities: ["read"], requires_sandbox: false }]);
  });

  it("refuses an instance named like a skill", async () => {
    await registerSkills(core.sql, [
      {
        name: "clash",
        requiresSandbox: true,
      } as never,
    ]);
    const clash = {
      ...(WEATHER as NonNullable<typeof WEATHER>),
      name: "clash",
    };
    await expect(
      registerPrometheusInstances(core.sql, [clash]),
    ).rejects.toBeInstanceOf(InstanceNameTaken);
  });
});
