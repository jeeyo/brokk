// Evaluates an ordered OpenCode 2 permission list the way OpenCode 2.3.0
// does (check C6, "Permission rules in version 2"): each rule's `action` and
// `resource` are whole-value wildcards in which `*` matches anything,
// including `/`; the last matching rule wins.

export const EFFECTS = ["allow", "ask", "deny"] as const;
export type Effect = (typeof EFFECTS)[number];

export interface Rule {
  action: string;
  resource: string;
  effect: Effect;
}

const cache = new Map<string, RegExp>();

/** Whether `value` matches the whole-value wildcard `pattern`. */
export function wildcardMatch(pattern: string, value: string): boolean {
  let re = cache.get(pattern);
  if (!re) {
    const body = pattern
      .split("*")
      .map((part) => part.replace(/[\\^$.|?+()[\]{}]/g, "\\$&"))
      .join(".*");
    re = new RegExp(`^${body}$`, "s");
    cache.set(pattern, re);
  }
  return re.test(value);
}

/**
 * The effect of the last rule matching `action` and `resource`, or
 * `fallback` when none matches. OpenCode's own base list starts with
 * `* * allow`, so the safe fallback for a check is "allow".
 */
export function evaluate(
  rules: readonly Rule[],
  action: string,
  resource: string,
  fallback: Effect = "allow",
): Effect {
  let effect = fallback;
  for (const rule of rules) {
    if (
      wildcardMatch(rule.action, action) &&
      wildcardMatch(rule.resource, resource)
    ) {
      effect = rule.effect;
    }
  }
  return effect;
}

/** Checks that `value` is a well-formed rule list; throws naming the first bad entry. */
export function parseRules(value: unknown, where: string): Rule[] {
  if (!Array.isArray(value)) {
    throw new Error(`${where}: permissions must be a list`);
  }
  return value.map((entry: unknown, i) => {
    const r = entry as Partial<Record<keyof Rule, unknown>> | null;
    if (
      typeof r !== "object" ||
      r === null ||
      typeof r.action !== "string" ||
      typeof r.resource !== "string" ||
      typeof r.effect !== "string" ||
      !(EFFECTS as readonly string[]).includes(r.effect)
    ) {
      throw new Error(`${where}: permission ${i} is not a valid rule`);
    }
    return {
      action: r.action,
      resource: r.resource,
      effect: r.effect as Effect,
    };
  });
}
