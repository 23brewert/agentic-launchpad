import { and, desc, eq, gt, isNull } from "drizzle-orm";
import type { Database } from "./client.js";
import type { User } from "./auth-repository.js";
import { oauthClients, oauthCodes, oauthGrants, oauthTokens, users } from "./schema.js";

export type OAuthClient = typeof oauthClients.$inferSelect;
export type OAuthGrant = typeof oauthGrants.$inferSelect;
export type OAuthCode = typeof oauthCodes.$inferSelect;

export interface ConnectedAgent {
  id: string;
  clientId: string;
  clientName: string;
  scope: string;
  createdAt: Date;
  lastUsedAt: Date | null;
}

/** Storage for the built-in OAuth server that agents use to reach the MCP server. */
export function createOAuthRepository(db: Database) {
  return {
    async getClient(clientId: string): Promise<OAuthClient | undefined> {
      const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId));
      return row;
    },

    /** Saves a client; metadata-document clients refresh their stored copy each time they are fetched. */
    async upsertClient(input: Pick<OAuthClient, "clientId" | "clientName" | "redirectUris" | "source">) {
      const [row] = await db
        .insert(oauthClients)
        .values(input)
        .onConflictDoUpdate({
          target: oauthClients.clientId,
          set: { clientName: input.clientName, redirectUris: input.redirectUris, updatedAt: new Date() },
        })
        .returning();
      return row!;
    },

    /** Records the user's consent and a single-use code for it. */
    async createGrantWithCode(input: {
      userId: string;
      clientId: string;
      resource: string;
      scope: string;
      codeHash: string;
      redirectUri: string;
      codeChallenge: string;
      expiresAt: Date;
    }): Promise<OAuthGrant> {
      return db.transaction(async (tx) => {
        const [grant] = await tx
          .insert(oauthGrants)
          .values({ userId: input.userId, clientId: input.clientId, resource: input.resource, scope: input.scope })
          .returning();
        await tx.insert(oauthCodes).values({
          codeHash: input.codeHash,
          grantId: grant!.id,
          redirectUri: input.redirectUri,
          codeChallenge: input.codeChallenge,
          expiresAt: input.expiresAt,
        });
        return grant!;
      });
    },

    /**
     * Marks a code used and returns it with its grant. A code presented twice
     * means it leaked, so the second attempt revokes the whole grant.
     */
    async consumeCode(codeHash: string): Promise<{ code: OAuthCode; grant: OAuthGrant } | "replayed" | undefined> {
      const [row] = await db
        .select({ code: oauthCodes, grant: oauthGrants })
        .from(oauthCodes)
        .innerJoin(oauthGrants, eq(oauthCodes.grantId, oauthGrants.id))
        .where(eq(oauthCodes.codeHash, codeHash));
      if (!row) return undefined;
      const claimed = await db
        .update(oauthCodes)
        .set({ usedAt: new Date() })
        .where(and(eq(oauthCodes.codeHash, codeHash), isNull(oauthCodes.usedAt)))
        .returning({ codeHash: oauthCodes.codeHash });
      if (claimed.length === 0) {
        await this.revokeGrantById(row.grant.id);
        return "replayed";
      }
      if (row.code.expiresAt <= new Date() || row.grant.revokedAt) return undefined;
      return row;
    },

    async issueTokens(input: {
      grantId: string;
      accessHash: string;
      accessExpiresAt: Date;
      refreshHash: string;
      refreshExpiresAt: Date;
    }): Promise<void> {
      await db.insert(oauthTokens).values([
        { grantId: input.grantId, kind: "access", tokenHash: input.accessHash, expiresAt: input.accessExpiresAt },
        { grantId: input.grantId, kind: "refresh", tokenHash: input.refreshHash, expiresAt: input.refreshExpiresAt },
      ]);
    },

    /** Returns the grant and user behind a live access token, or undefined. */
    async findAccessToken(tokenHash: string): Promise<{ grant: OAuthGrant; user: User } | undefined> {
      const now = new Date();
      const [row] = await db
        .select({ grant: oauthGrants, user: users })
        .from(oauthTokens)
        .innerJoin(oauthGrants, eq(oauthTokens.grantId, oauthGrants.id))
        .innerJoin(users, eq(oauthGrants.userId, users.id))
        .where(
          and(
            eq(oauthTokens.tokenHash, tokenHash),
            eq(oauthTokens.kind, "access"),
            isNull(oauthTokens.revokedAt),
            gt(oauthTokens.expiresAt, now),
            isNull(oauthGrants.revokedAt),
            isNull(users.disabled),
          ),
        );
      if (row) await db.update(oauthGrants).set({ lastUsedAt: now }).where(eq(oauthGrants.id, row.grant.id));
      return row;
    },

    /**
     * Spends a refresh token. Rotation means each one works once; presenting a
     * spent one revokes the grant, since only a thief would have a stale copy.
     */
    async useRefreshToken(tokenHash: string): Promise<OAuthGrant | "replayed" | undefined> {
      const [row] = await db
        .select({ token: oauthTokens, grant: oauthGrants })
        .from(oauthTokens)
        .innerJoin(oauthGrants, eq(oauthTokens.grantId, oauthGrants.id))
        .where(and(eq(oauthTokens.tokenHash, tokenHash), eq(oauthTokens.kind, "refresh")));
      if (!row || row.grant.revokedAt) return undefined;
      const spent = await db
        .update(oauthTokens)
        .set({ revokedAt: new Date() })
        .where(and(eq(oauthTokens.id, row.token.id), isNull(oauthTokens.revokedAt)))
        .returning({ id: oauthTokens.id });
      if (spent.length === 0) {
        await this.revokeGrantById(row.grant.id);
        return "replayed";
      }
      if (row.token.expiresAt <= new Date()) return undefined;
      return row.grant;
    },

    async revokeGrantById(grantId: string): Promise<void> {
      const now = new Date();
      await db.update(oauthGrants).set({ revokedAt: now }).where(eq(oauthGrants.id, grantId));
      await db
        .update(oauthTokens)
        .set({ revokedAt: now })
        .where(and(eq(oauthTokens.grantId, grantId), isNull(oauthTokens.revokedAt)));
    },

    /** Revokes every agent grant and token, for an incident. Agents must be approved again. Returns the grants revoked. */
    async revokeAllGrants(): Promise<number> {
      const now = new Date();
      const rows = await db.update(oauthGrants).set({ revokedAt: now }).where(isNull(oauthGrants.revokedAt)).returning({ id: oauthGrants.id });
      await db.update(oauthTokens).set({ revokedAt: now }).where(isNull(oauthTokens.revokedAt));
      return rows.length;
    },

    /** Agents the user has approved and not revoked. */
    async listConnectedAgents(userId: string): Promise<ConnectedAgent[]> {
      return db
        .select({
          id: oauthGrants.id,
          clientId: oauthGrants.clientId,
          clientName: oauthClients.clientName,
          scope: oauthGrants.scope,
          createdAt: oauthGrants.createdAt,
          lastUsedAt: oauthGrants.lastUsedAt,
        })
        .from(oauthGrants)
        .innerJoin(oauthClients, eq(oauthGrants.clientId, oauthClients.clientId))
        .where(and(eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)))
        .orderBy(desc(oauthGrants.createdAt));
    },

    /** Revokes one of the user's own grants. Returns false if it is not theirs or already revoked. */
    async revokeGrant(userId: string, grantId: string): Promise<boolean> {
      const [row] = await db
        .select({ id: oauthGrants.id })
        .from(oauthGrants)
        .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userId, userId), isNull(oauthGrants.revokedAt)));
      if (!row) return false;
      await this.revokeGrantById(row.id);
      return true;
    },
  };
}

export type OAuthRepository = ReturnType<typeof createOAuthRepository>;
