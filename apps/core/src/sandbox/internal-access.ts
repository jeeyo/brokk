// The internal access list's rules (Phase 7 addendum, "The internal access list").
// Plain functions with no Node import, so the web UI may use the same rule.

export const INTERNAL_ACCESS_MAX = 20;
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * The hostname lower-cased and trimmed, or null when it is not `domain` or
 * a name under it made of letters, digits and hyphens (1 to 63 per label,
 * 253 in all), with no wildcard, port, path or scheme.
 */
export function normalizeHostname(raw: unknown, domain: string): string | null {
  if (typeof raw !== "string") return null;
  const h = raw.trim().toLowerCase();
  if (h.length === 0 || h.length > 253) return null;
  const d = domain.toLowerCase();
  if (h !== d && !h.endsWith(`.${d}`)) return null;
  if (!h.split(".").every((l) => LABEL.test(l))) return null;
  return h;
}

/** The checked list, or null when any entry fails or there are more than 20. */
export function normalizeHostnames(
  raw: unknown,
  domain: string,
): string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  for (const r of raw) {
    const h = normalizeHostname(r, domain);
    if (h === null) return null;
    if (!out.includes(h)) out.push(h);
  }
  return out.length > INTERNAL_ACCESS_MAX ? null : out;
}
