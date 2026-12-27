// Checks an input object against declared field types.
import type { FieldSpec, FieldSpecs, Input, InputValue } from "./types.js";

const TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

export type CheckResult =
  { ok: true; value: Input } | { ok: false; field?: string };

/** True for a real calendar date written as YYYY-MM-DD. */
export function isDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = DATE.exec(value);
  if (!m) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** True for an ISO 8601 time with a `Z` or `±hh:mm` offset. */
export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !TIMESTAMP.test(value)) return false;
  return isDate(value.slice(0, 10)) && !Number.isNaN(Date.parse(value));
}

function checkOne(spec: FieldSpec, value: unknown): value is InputValue {
  switch (spec.type) {
    case "string":
      return (
        typeof value === "string" &&
        (spec.max === undefined || value.length <= spec.max)
      );
    case "integer":
      return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        (spec.max === undefined || value <= spec.max)
      );
    case "boolean":
      return typeof value === "boolean";
    case "timestamp":
      return isTimestamp(value);
    case "date":
      return isDate(value);
    case "enum":
      return typeof value === "string" && (spec.values ?? []).includes(value);
  }
}

/**
 * Checks `input` against `specs`. A missing required field, a value of the
 * wrong type, or a field that is not declared fails, naming the field.
 */
export function checkInput(specs: FieldSpecs, input: unknown): CheckResult {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false };
  }
  const record = input as Record<string, unknown>;
  for (const name of Object.keys(record)) {
    if (!Object.hasOwn(specs, name)) return { ok: false, field: name };
  }
  const out: Record<string, InputValue> = {};
  for (const [name, spec] of Object.entries(specs)) {
    const value = record[name];
    if (value === undefined || value === null) {
      if (spec.required) return { ok: false, field: name };
      continue;
    }
    if (!checkOne(spec, value)) return { ok: false, field: name };
    out[name] = value;
  }
  return { ok: true, value: out };
}
