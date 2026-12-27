// Phase 11: several users. Each user's bots (and everything under them) are
// theirs alone; the admin invites users and sets their limits but cannot
// see their bots or conversations. A user signs in with a password (an
// scrypt hash, as BROKK_OWNER_PASSWORD_HASH) or through the identity
// provider (its subject). Invites are one-use links, kept only as a hash.
import { sql } from "drizzle-orm";
import {
  bytea,
  check,
  pgTable,
  primaryKey,
  text,
  timestamptz,
  unique,
  uuid,
} from "./columns.js";

export const USER_ROLES = ["admin", "user"] as const;
export type UserRole = (typeof USER_ROLES)[number];
export const USER_STATUSES = ["active", "disabled"] as const;
export type UserStatus = (typeof USER_STATUSES)[number];
export const LOGIN_KINDS = ["password", "oidc"] as const;
export type UserLoginKind = (typeof LOGIN_KINDS)[number];

/** The user today's single owner becomes (migration 0013). */
export const FIRST_ADMIN_ID = "00000000-0000-4000-8000-000000000001";

export const users = pgTable(
  "users",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    /** Lower case; letters, digits, . _ - */
    username: text("username").notNull().unique("users_username_key"),
    displayName: text("display_name").notNull(),
    role: text("role").$type<UserRole>().notNull().default("user"),
    status: text("status").$type<UserStatus>().notNull().default("active"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  () => [
    check("users_role_check", sql`role in ('admin', 'user')`),
    check("users_status_check", sql`status in ('active', 'disabled')`),
  ],
);

export const userLogins = pgTable(
  "user_logins",
  {
    id: uuid("id")
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<UserLoginKind>().notNull(),
    /** `password`: the user name; `oidc`: the identity provider's subject. */
    subject: text("subject").notNull(),
    /** `password` only: `scrypt$N$r$p$salt$hash`. Never logged. */
    passwordHash: text("password_hash"),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    unique("user_logins_kind_subject_key").on(t.kind, t.subject),
    check("user_logins_kind_check", sql`kind in ('password', 'oidc')`),
  ],
);

export const invites = pgTable("invites", {
  id: uuid("id")
    .primaryKey()
    .default(sql`gen_random_uuid()`),
  /** SHA-256 of the token in the link; the token itself is shown once. */
  tokenHash: bytea("token_hash").notNull().unique("invites_token_hash_key"),
  createdBy: uuid("created_by").references(() => users.id, {
    onDelete: "set null",
  }),
  expiresAt: timestamptz("expires_at").notNull(),
  usedBy: uuid("used_by").references(() => users.id, { onDelete: "set null" }),
  usedAt: timestamptz("used_at"),
  createdAt: timestamptz("created_at")
    .notNull()
    .default(sql`now()`),
});

/**
 * Phase 11 step 2: the internal hostnames the admin opens to a user. That
 * user's bots may list only these for the internal proxy (the admin's own bots
 * any hostname under the internal domain); the proxy's view drops the rest.
 */
export const userHomeHosts = pgTable(
  "user_home_hosts",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    hostname: text("hostname").notNull(),
    createdAt: timestamptz("created_at")
      .notNull()
      .default(sql`now()`),
  },
  (t) => [primaryKey({ columns: [t.userId, t.hostname] })],
);
