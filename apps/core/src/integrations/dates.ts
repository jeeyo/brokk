/**
 * Raw queries through the shared client return timestamps as text, because
 * Drizzle replaces postgres.js's date parsers on that client. Every
 * timestamp read from a raw query goes through this.
 */
export function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}
