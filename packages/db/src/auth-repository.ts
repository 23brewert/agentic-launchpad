import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { auditEvents, sessions, users } from "./schema.js";

export type User = typeof users.$inferSelect;
export type Session = typeof sessions.$inferSelect;

export function createAuthRepository(db: Database) {
  return {
    /** Creates or refreshes an OIDC user from verified ID token claims. */
    async upsertOidcUser(input: {
      issuer: string;
      subject: string;
      email: string;
      name: string;
      groups: string[];
    }): Promise<User> {
      // A user the IdP provisioned over SCIM is linked on first sign-in, by
      // its externalId (usually the token's subject) or else its email.
      const [linked] = await db.select({ id: users.id }).from(users).where(and(eq(users.issuer, input.issuer), eq(users.subject, input.subject)));
      if (!linked) {
        const [provisioned] = await db
          .select()
          .from(users)
          .where(
            and(
              eq(users.scimManaged, true),
              isNull(users.subject),
              or(eq(users.externalId, input.subject), sql`lower(${users.email}) = lower(${input.email})`),
            ),
          )
          .orderBy(sql`${users.externalId} = ${input.subject} desc`)
          .limit(1);
        if (provisioned) {
          const [row] = await db
            .update(users)
            .set({ issuer: input.issuer, subject: input.subject, groups: input.groups, lastLoginAt: new Date() })
            .where(eq(users.id, provisioned.id))
            .returning();
          return row!;
        }
      }
      const [row] = await db
        .insert(users)
        .values({ source: "oidc", ...input, lastLoginAt: new Date() })
        .onConflictDoUpdate({
          target: [users.issuer, users.subject],
          set: { email: input.email, name: input.name, groups: input.groups, lastLoginAt: new Date() },
        })
        .returning();
      return row!;
    },

    async findLocalUser(email: string): Promise<User | undefined> {
      const [row] = await db
        .select()
        .from(users)
        .where(and(eq(users.source, "local"), eq(users.email, email.toLowerCase())));
      return row;
    },

    async createLocalUser(input: { email: string; name: string; passwordHash: string }): Promise<User> {
      const [row] = await db
        .insert(users)
        .values({ source: "local", email: input.email.toLowerCase(), name: input.name, passwordHash: input.passwordHash })
        .returning();
      return row!;
    },

    async setTotpSecret(userId: string, encryptedSecret: string): Promise<void> {
      await db.update(users).set({ totpSecret: encryptedSecret, totpConfirmedAt: null }).where(eq(users.id, userId));
    },

    async confirmTotp(userId: string): Promise<void> {
      await db.update(users).set({ totpConfirmedAt: new Date() }).where(eq(users.id, userId));
    },

    async recordLogin(userId: string): Promise<void> {
      await db.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, userId));
    },

    async createSession(input: { tokenHash: string; userId: string; expiresAt: Date; mfaVerified: boolean }) {
      await db.insert(sessions).values({
        tokenHash: input.tokenHash,
        userId: input.userId,
        expiresAt: input.expiresAt,
        mfaVerified: input.mfaVerified ? new Date() : null,
      });
    },

    /** Returns a live session and its user, or undefined if expired, revoked or disabled. */
    async findSession(tokenHash: string): Promise<{ session: Session; user: User } | undefined> {
      const [row] = await db
        .select({ session: sessions, user: users })
        .from(sessions)
        .innerJoin(users, eq(sessions.userId, users.id))
        .where(
          and(
            eq(sessions.tokenHash, tokenHash),
            isNull(sessions.revokedAt),
            gt(sessions.expiresAt, new Date()),
            isNull(users.disabled),
          ),
        );
      return row;
    },

    async markSessionMfa(tokenHash: string): Promise<void> {
      await db.update(sessions).set({ mfaVerified: new Date() }).where(eq(sessions.tokenHash, tokenHash));
    },

    /** Records activity for the idle timeout. Callers throttle it to about once a minute. */
    async touchSession(tokenHash: string, at = new Date()): Promise<void> {
      await db.update(sessions).set({ lastSeenAt: at }).where(eq(sessions.tokenHash, tokenHash));
    },

    /** Ends every session of a user, for "sign out everywhere" and when an admin disables someone. Returns how many ended. */
    async revokeUserSessions(userId: string): Promise<number> {
      const rows = await db
        .update(sessions)
        .set({ revokedAt: new Date() })
        .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt)))
        .returning({ tokenHash: sessions.tokenHash });
      return rows.length;
    },

    async revokeSession(tokenHash: string): Promise<void> {
      await db.update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.tokenHash, tokenHash));
    },

    async auditAuth(input: {
      actor: string;
      action: string;
      decision: "allow" | "deny";
      detail?: Record<string, unknown>;
    }): Promise<void> {
      await db.insert(auditEvents).values({
        actorType: "user",
        actor: input.actor,
        action: input.action,
        resourceType: "session",
        resourceId: null,
        decision: input.decision,
        detail: input.detail ?? {},
      });
    },
  };
}

export type AuthRepository = ReturnType<typeof createAuthRepository>;
