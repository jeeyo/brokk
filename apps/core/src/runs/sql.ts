// Shared helpers for raw SQL through the shared postgres.js client.
//
// Drizzle replaces the client's date parsers and serializers, so times go in
// as ISO text cast with ::timestamptz and come back as text (read them with
// asDate). jsonb goes in as JSON text cast with ::jsonb. bigint comes back as
// text; read it with Number().

import type postgres from "postgres";
import { now } from "../clock.js";
import { asDate } from "../integrations/dates.js";

/** A query function: the pool or a transaction. */
export type Q = postgres.ISql;
/** The pool, which can open transactions. */
export type Sql = postgres.Sql;
/** Anything that can open a transaction (the pool or a transaction, as a savepoint). */
export type Tx = postgres.TransactionSql;

export function iso(d: Date): string {
  return d.toISOString();
}

export function isoOrNull(v: Date | string | null | undefined): string | null {
  return v === null || v === undefined ? null : asDate(v).toISOString();
}

/**
 * Milliseconds from `at` to the clock's now, never negative. Sent to the web
 * UI as an elapsed time rather than a timestamp, so the browser's own clock
 * (or the test clock) cannot skew it.
 */
export function elapsedSince(at: Date | string): number {
  return Math.max(0, now().getTime() - asDate(at).getTime());
}

export function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

export function num(v: string | number | null | undefined): number {
  return v === null || v === undefined ? 0 : Number(v);
}

export function numOrNull(
  v: string | number | null | undefined,
): number | null {
  return v === null || v === undefined ? null : Number(v);
}

export const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

/** Runs `fn` in a transaction: a new one on the pool, a savepoint inside one. */
export function inTx<T>(q: Q, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const opener = q as unknown as {
    begin?: (cb: (tx: Tx) => Promise<T>) => Promise<T>;
    savepoint?: (cb: (tx: Tx) => Promise<T>) => Promise<T>;
  };
  if (typeof opener.savepoint === "function") return opener.savepoint(fn);
  if (typeof opener.begin === "function") return opener.begin(fn);
  throw new Error("not a pool or transaction");
}
