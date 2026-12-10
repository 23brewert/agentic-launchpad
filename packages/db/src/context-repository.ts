import { type ContextCategory, type ContextDocumentInput, type ContextDocumentSummary, type ContextPriority, type ContextScope, orderContextDocuments } from "@launchpad/core";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import type { Database } from "./client.js";
import { type Actor, DomainError } from "./repository.js";
import { auditEvents, contextDocuments, contextDocumentVersions, orgUnits, projects } from "./schema.js";

type Row = typeof contextDocuments.$inferSelect;

/** A document with its body. */
export interface ContextDocument extends ContextDocumentSummary {
  body: string;
  createdBy: string;
  createdAt: string;
}

export interface ContextDocumentVersion {
  version: number;
  title: string;
  category: ContextCategory;
  priority: ContextPriority;
  summary: string;
  body: string;
  changeNote: string | null;
  createdBy: string;
  createdAt: string;
}

function scopeOf(row: Row): ContextScope {
  if (row.scopeType === "org_unit") return { type: "org_unit", id: row.orgUnitId! };
  if (row.scopeType === "project") return { type: "project", id: row.projectId! };
  return { type: "global" };
}

function columns(input: ContextDocumentInput) {
  return {
    slug: input.slug,
    title: input.title,
    category: input.category,
    priority: input.priority,
    summary: input.summary,
    body: input.body,
    scopeType: input.scope.type,
    orgUnitId: input.scope.type === "org_unit" ? input.scope.id : null,
    projectId: input.scope.type === "project" ? input.scope.id : null,
  };
}

function isSlugTaken(error: unknown): boolean {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.code === "23505" || e.cause?.code === "23505";
}

/** Company context documents and their versions. Every change is audited. */
export function createContextRepository(db: Database) {
  async function names(): Promise<{ units: Map<string, string>; projects: Map<string, string> }> {
    const [units, projs] = await Promise.all([
      db.select({ id: orgUnits.id, name: orgUnits.name }).from(orgUnits),
      db.select({ id: projects.id, name: projects.name }).from(projects),
    ]);
    return { units: new Map(units.map((u) => [u.id, u.name])), projects: new Map(projs.map((p) => [p.id, p.name])) };
  }

  function summaryOf(row: Row, n: Awaited<ReturnType<typeof names>>): ContextDocumentSummary {
    const scope = scopeOf(row);
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      category: row.category as ContextCategory,
      priority: row.priority as ContextPriority,
      summary: row.summary,
      scope,
      scopeName: scope.type === "org_unit" ? (n.units.get(scope.id) ?? "Org unit") : scope.type === "project" ? (n.projects.get(scope.id) ?? "Project") : "Company",
      version: row.version,
      updatedBy: row.updatedBy,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  function full(row: Row, n: Awaited<ReturnType<typeof names>>): ContextDocument {
    return { ...summaryOf(row, n), body: row.body, createdBy: row.createdBy, createdAt: row.createdAt.toISOString() };
  }

  async function audit(tx: Database, actor: Actor, action: string, row: Row, detail: Record<string, unknown>) {
    await tx.insert(auditEvents).values({
      actorType: actor.type,
      actor: actor.id,
      action,
      resourceType: "context_document",
      resourceId: row.id,
      decision: "allow",
      detail: { slug: row.slug, title: row.title, scope: scopeOf(row), version: row.version, ...detail },
    });
  }

  async function checkScope(scope: ContextScope) {
    if (scope.type === "org_unit") {
      const [unit] = await db.select({ id: orgUnits.id }).from(orgUnits).where(eq(orgUnits.id, scope.id));
      if (!unit) throw new DomainError("not_found", "org unit not found");
    }
    if (scope.type === "project") {
      const [project] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, scope.id));
      if (!project) throw new DomainError("not_found", "project not found");
    }
  }

  async function addVersion(tx: Database, actor: Actor, row: Row, changeNote: string | undefined) {
    await tx.insert(contextDocumentVersions).values({
      documentId: row.id,
      version: row.version,
      title: row.title,
      category: row.category,
      priority: row.priority,
      summary: row.summary,
      body: row.body,
      changeNote: changeNote ?? null,
      createdBy: actor.id,
    });
  }

  const conflict = (input: ContextDocumentInput) => new DomainError("conflict", `a document with slug ${input.slug} already exists at this scope`);

  return {
    async list(): Promise<ContextDocumentSummary[]> {
      const [rows, n] = await Promise.all([db.select().from(contextDocuments).orderBy(asc(contextDocuments.title)), names()]);
      return rows.map((r) => summaryOf(r, n));
    },

    async get(id: string): Promise<ContextDocument | undefined> {
      const [row] = await db.select().from(contextDocuments).where(eq(contextDocuments.id, id));
      return row && full(row, await names());
    },

    async create(actor: Actor, input: ContextDocumentInput): Promise<ContextDocument> {
      await checkScope(input.scope);
      try {
        const row = await db.transaction(async (tx) => {
          const [row] = await tx
            .insert(contextDocuments)
            .values({ ...columns(input), version: 1, createdBy: actor.id, updatedBy: actor.id })
            .returning();
          await addVersion(tx, actor, row!, input.changeNote ?? "Created");
          await audit(tx, actor, "context.create", row!, { category: input.category, priority: input.priority });
          return row!;
        });
        return full(row, await names());
      } catch (error) {
        if (isSlugTaken(error)) throw conflict(input);
        throw error;
      }
    },

    /** Saves a new version. Saving with nothing changed keeps the current version. */
    async update(actor: Actor, id: string, input: ContextDocumentInput): Promise<ContextDocument> {
      await checkScope(input.scope);
      try {
        const row = await db.transaction(async (tx) => {
          const [current] = await tx.select().from(contextDocuments).where(eq(contextDocuments.id, id)).for("update");
          if (!current) throw new DomainError("not_found", "context document not found");
          const next = columns(input);
          const same = (Object.keys(next) as (keyof typeof next)[]).every((k) => current[k] === next[k]);
          if (same) return current;
          const [row] = await tx
            .update(contextDocuments)
            .set({ ...next, version: current.version + 1, updatedBy: actor.id, updatedAt: new Date() })
            .where(eq(contextDocuments.id, id))
            .returning();
          await addVersion(tx, actor, row!, input.changeNote);
          await audit(tx, actor, "context.update", row!, {
            previousVersion: current.version,
            ...(input.changeNote ? { changeNote: input.changeNote } : {}),
            ...(current.scopeType !== row!.scopeType || current.orgUnitId !== row!.orgUnitId || current.projectId !== row!.projectId
              ? { previousScope: scopeOf(current) }
              : {}),
          });
          return row!;
        });
        return full(row, await names());
      } catch (error) {
        if (isSlugTaken(error)) throw conflict(input);
        throw error;
      }
    },

    async remove(actor: Actor, id: string): Promise<boolean> {
      return db.transaction(async (tx) => {
        const [row] = await tx.delete(contextDocuments).where(eq(contextDocuments.id, id)).returning();
        if (row) await audit(tx, actor, "context.delete", row, {});
        return Boolean(row);
      });
    },

    async versions(id: string): Promise<Omit<ContextDocumentVersion, "body">[]> {
      const rows = await db
        .select()
        .from(contextDocumentVersions)
        .where(eq(contextDocumentVersions.documentId, id))
        .orderBy(desc(contextDocumentVersions.version));
      return rows.map((r) => ({
        version: r.version,
        title: r.title,
        category: r.category as ContextCategory,
        priority: r.priority as ContextPriority,
        summary: r.summary,
        changeNote: r.changeNote,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
      }));
    },

    async version(id: string, version: number): Promise<ContextDocumentVersion | undefined> {
      const [r] = await db
        .select()
        .from(contextDocumentVersions)
        .where(and(eq(contextDocumentVersions.documentId, id), eq(contextDocumentVersions.version, version)));
      if (!r) return undefined;
      return {
        version: r.version,
        title: r.title,
        category: r.category as ContextCategory,
        priority: r.priority as ContextPriority,
        summary: r.summary,
        body: r.body,
        changeNote: r.changeNote,
        createdBy: r.createdBy,
        createdAt: r.createdAt.toISOString(),
      };
    },

    /** The org units above and including this one, outermost first. */
    async unitChain(orgUnitId: string): Promise<string[]> {
      const rows = (await db.execute(sql`
        with recursive chain(id, parent_id, depth) as (
          select u.id, u.parent_id, 0 from org_units u where u.id = ${orgUnitId}
          union all
          select u.id, u.parent_id, c.depth + 1 from org_units u join chain c on u.id = c.parent_id
        )
        select id from chain order by depth desc`)) as unknown as { rows: { id: string }[] };
      return rows.rows.map((r) => r.id);
    },

    /**
     * The documents that apply to a project: the company's, every org unit's
     * from the outermost to its team, and its own, in that order.
     */
    async forProject(projectId: string): Promise<ContextDocumentSummary[]> {
      const [project] = await db.select({ teamId: projects.teamId }).from(projects).where(eq(projects.id, projectId));
      if (!project) throw new DomainError("not_found", "project not found");
      const chain = await this.unitChain(project.teamId);
      const all = await this.list();
      const applies = all.filter(
        (d) => d.scope.type === "global" || (d.scope.type === "project" && d.scope.id === projectId) || (d.scope.type === "org_unit" && chain.includes(d.scope.id)),
      );
      return orderContextDocuments(applies, chain);
    },

    /** The documents for everything under an org unit, or the company's alone. */
    async forOrgUnit(orgUnitId: string | undefined): Promise<ContextDocumentSummary[]> {
      const chain = orgUnitId ? await this.unitChain(orgUnitId) : [];
      const all = await this.list();
      return orderContextDocuments(
        all.filter((d) => d.scope.type === "global" || (d.scope.type === "org_unit" && chain.includes(d.scope.id))),
        chain,
      );
    },
  };
}

export type ContextRepository = ReturnType<typeof createContextRepository>;
