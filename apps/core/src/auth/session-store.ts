// Sessions kept in the `sessions` table.

import { eq } from "drizzle-orm";
import type { Database } from "@brokk/db";
import { sessions, users } from "@brokk/db/schema";
import {
  FIRST_ADMIN,
  type SessionRecord,
  type SessionStore,
  type SessionUser,
} from "./session.js";

export class DbSessionStore implements SessionStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
  }

  async create(
    subject: string,
    displayName: string | null,
    createdAt: Date,
    expiresAt: Date,
    user: SessionUser = FIRST_ADMIN,
  ): Promise<SessionRecord> {
    const [row] = await this.db
      .insert(sessions)
      .values({ subject, displayName, createdAt, expiresAt, userId: user.id })
      .returning();
    if (!row) throw new Error("session insert returned no row");
    return {
      id: row.id,
      subject: row.subject,
      user,
      displayName: row.displayName,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    };
  }

  async find(id: string): Promise<SessionRecord | undefined> {
    const [found] = await this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(eq(sessions.id, id))
      .limit(1);
    // A disabled user's sessions stop at once (Phase 11).
    if (!found || found.user.status !== "active") return undefined;
    const row = found.session;
    return {
      id: row.id,
      subject: row.subject,
      user: { id: found.user.id, role: found.user.role },
      displayName: row.displayName,
      createdAt: row.createdAt,
      expiresAt: row.expiresAt,
    };
  }

  async delete(id: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.id, id));
  }
}
