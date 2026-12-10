import {
  type Action,
  BaseImageRuleInput,
  mergeThresholds,
  environmentNameOf,
  nextEnvironment,
  resolveEnvironment,
  EnvironmentRef,
  parseImageRef,
  PromotionInput,
  RECOMMENDED_COMPANY_THRESHOLDS,
  RegisterImageInput,
  ThresholdLayerInput,
  type ThresholdLevel,
  WaiverDecisionInput,
  WaiverRequestInput,
  waiverWindowError,
} from "@launchpad/core";
import type { Actor, GatesRepository, ImageRow, Repository, Resource } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { GateService } from "./service.js";

export interface GateRouteDeps {
  repo: Repository;
  gates: GatesRepository;
  service: GateService;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown, reply: FastifyReply): z.infer<T> | undefined {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
  return undefined;
}

/** Image summary without the full evidence document. */
function summary(image: ImageRow) {
  const { evidence, ...rest } = image;
  return { ...rest, hasEvidence: evidence !== null };
}

/**
 * Gate routes: base image allowlist, thresholds, image registration and
 * results, promotions and waivers.
 */
export function registerGateRoutes(app: FastifyInstance, deps: GateRouteDeps): void {
  const { repo, gates, service, authorize, actorOf } = deps;

  async function projectOr404(id: string, reply: FastifyReply) {
    const project = UUID.test(id) ? await repo.getProject(id) : undefined;
    if (!project) void reply.code(404).send({ error: "not_found", message: "project not found" });
    return project;
  }

  async function imageOr404(projectId: string, imageId: string, reply: FastifyReply) {
    const image = UUID.test(imageId) ? await gates.getImage(imageId) : undefined;
    if (!image || image.projectId !== projectId) {
      void reply.code(404).send({ error: "not_found", message: "image not found" });
      return undefined;
    }
    return image;
  }

  // ------------------------------------------------------- base image allowlist

  // Every signed-in user and agent may read the allowlist, so builds can pick an approved base.
  app.get("/api/v1/admin/base-images", async () => ({ items: await gates.listBaseImageRules() }));

  app.post("/api/v1/admin/base-images", async (request, reply) => {
    await authorize(request, "base_image.manage", { type: "global" });
    const input = parse(BaseImageRuleInput, request.body, reply);
    if (!input) return reply;
    return reply.code(201).send(await gates.createBaseImageRule(actorOf(request), input));
  });

  app.put<{ Params: { id: string } }>("/api/v1/admin/base-images/:id", async (request, reply) => {
    await authorize(request, "base_image.manage", { type: "global" });
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "not_found" });
    const input = parse(BaseImageRuleInput, request.body, reply);
    if (!input) return reply;
    return gates.updateBaseImageRule(actorOf(request), request.params.id, input);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/admin/base-images/:id", async (request, reply) => {
    await authorize(request, "base_image.manage", { type: "global" });
    if (!UUID.test(request.params.id)) return reply.code(404).send({ error: "not_found" });
    await gates.deleteBaseImageRule(actorOf(request), request.params.id);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------- thresholds

  app.get<{ Params: { id: string } }>("/api/v1/org-units/:id/thresholds", async (request, reply) => {
    const unit = UUID.test(request.params.id) ? await repo.getOrgUnit(request.params.id) : undefined;
    if (!unit) return reply.code(404).send({ error: "not_found" });
    const row = await gates.getThresholdLayer({ scope: unit.kind === "company" ? "company" : "team", orgUnitId: unit.id });
    return { orgUnitId: unit.id, kind: unit.kind, layer: row?.layer ?? null, updatedBy: row?.updatedBy ?? null, updatedAt: row?.updatedAt ?? null };
  });

  app.put<{ Params: { id: string } }>("/api/v1/org-units/:id/thresholds", async (request, reply) => {
    const unit = UUID.test(request.params.id) ? await repo.getOrgUnit(request.params.id) : undefined;
    if (!unit) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "threshold.manage", { type: "org_unit", id: unit.id });
    if (unit.kind === "department") {
      return reply.code(400).send({ error: "invalid", message: "thresholds are set on the company, a team or a project" });
    }
    const input = parse(ThresholdLayerInput, request.body, reply);
    if (!input) return reply;
    if (unit.kind === "team") {
      const company = await repo.getCompany();
      const companyLayer = company ? (await gates.getThresholdLayer({ scope: "company", orgUnitId: company.id }))?.layer : undefined;
      const { violations } = mergeThresholds({ company: companyLayer ?? RECOMMENDED_COMPANY_THRESHOLDS, team: input.layer });
      if (violations.length) return reply.code(400).send({ error: "threshold_violation", violations });
    }
    const scope = unit.kind === "company" ? "company" : "team";
    return gates.setThresholdLayer(actorOf(request), { scope, orgUnitId: unit.id }, input.layer);
  });

  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/thresholds", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "project.read", { type: "project", id: project.id });
    return service.effectiveThresholds(project.id);
  });

  app.put<{ Params: { id: string } }>("/api/v1/projects/:id/thresholds", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "threshold.manage", { type: "project", id: project.id });
    const input = parse(ThresholdLayerInput, request.body, reply);
    if (!input) return reply;
    const { company, team } = await service.layers(project.id);
    const levels: Partial<Record<ThresholdLevel, typeof input.layer>> = { project: input.layer };
    if (company) levels.company = company;
    if (team) levels.team = team;
    const { violations } = mergeThresholds(levels);
    if (violations.length) return reply.code(400).send({ error: "threshold_violation", violations });
    await gates.setThresholdLayer(actorOf(request), { scope: "project", projectId: project.id }, input.layer);
    return service.effectiveThresholds(project.id);
  });

  // ----------------------------------------------------------------- images

  app.post<{ Params: { id: string } }>(
    "/api/v1/projects/:id/images",
    async (request, reply) => {
      const project = await projectOr404(request.params.id, reply);
      if (!project) return reply;
      await authorize(request, "project.deploy", {
        type: "project",
        id: project.id,
      });
      const input = parse(RegisterImageInput, request.body, reply);
      if (!input) return reply;
      const digest = parseImageRef(input.ref).digest!;
      const actor = actorOf(request);
      const { image, created } = await gates.registerImage(actor, {
        projectId: project.id,
        ref: input.ref,
        digest,
      });
      // The first gate is the project's first environment: dev, or whatever comes first when it has no dev.
      const entry = nextEnvironment(project.environments);
      const evaluation =
        created && entry
          ? await gates.enqueueEvaluation(
              actor,
              image.id,
              entry.tier,
              environmentNameOf(entry),
            )
          : undefined;
      return reply
        .code(created ? 202 : 200)
        .send({ image: summary(image), evaluation });
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/v1/projects/:id/images",
    async (request, reply) => {
      const project = await projectOr404(request.params.id, reply);
      if (!project) return reply;
      await authorize(request, "project.read", {
        type: "project",
        id: project.id,
      });
      const rows = await gates.listImages(project.id);
      const items = await Promise.all(
        rows.map(async (image) => {
          const current = await gates.currentEnvironment(image.id);
          return {
            ...summary(image),
            currentTier: current?.tier ?? null,
            currentEnvironment: current?.name ?? null,
          };
        }),
      );
      return { items };
    },
  );

  app.get<{ Params: { id: string; imageId: string } }>(
    "/api/v1/projects/:id/images/:imageId",
    async (request, reply) => {
      const project = await projectOr404(request.params.id, reply);
      if (!project) return reply;
      await authorize(request, "project.read", {
        type: "project",
        id: project.id,
      });
      const image = await imageOr404(project.id, request.params.imageId, reply);
      if (!image) return reply;
      const [evaluations, promotions, current] = await Promise.all([
        gates.listEvaluations(image.id),
        gates.listPromotions(image.id),
        gates.currentEnvironment(image.id),
      ]);
      return {
        image,
        currentTier: current?.tier ?? null,
        currentEnvironment: current?.name ?? null,
        evaluations,
        promotions,
        verification: await verificationStatus(evaluations),
      };
    },
  );

  /** Says whether pending evaluations are queued behind others or waiting on a worker that is not running. */
  async function verificationStatus(evaluations: Array<{ status: string; requestedAt: Date }>) {
    const pending = evaluations.filter((e) => e.status === "pending");
    if (!pending.length || !gates.queueStatus) return undefined;
    const queue = await gates.queueStatus();
    const now = Date.now();
    const oldest = pending.reduce((a, b) => (a.requestedAt < b.requestedAt ? a : b));
    const ahead = gates.queuedAhead ? await gates.queuedAhead(oldest.requestedAt) : undefined;
    const lastActivity = [queue.lastStartedAt, queue.lastCompletedAt].filter((d): d is Date => d !== null).sort((a, b) => b.getTime() - a.getTime())[0];
    const waitingMinutes = queue.oldestPendingAt ? (now - queue.oldestPendingAt.getTime()) / 60_000 : 0;
    const idleMinutes = lastActivity ? (now - lastActivity.getTime()) / 60_000 : Infinity;
    const workerSilent = queue.running === 0 && waitingMinutes >= 3 && idleMinutes >= 3;
    return {
      queued: queue.pending,
      running: queue.running,
      ...(ahead !== undefined ? { ahead } : {}),
      lastWorkerActivityAt: lastActivity?.toISOString() ?? null,
      workerSilent,
      hint: workerSilent
        ? "Nothing has been verified for a while and evaluations are waiting: the gate worker is probably not running. Tell a platform admin (deployment <release>-worker); waiting will not help."
        : `Verification is queued${ahead ? ` behind ${ahead} other evaluation${ahead === 1 ? "" : "s"}` : ""}; each usually takes under a minute. Ask again shortly.`,
    };
  }

  // What the gate for a tier says right now, from stored evidence. Agents call this before promoting.
  app.get<{ Params: { id: string; imageId: string; tier: string } }>(
    "/api/v1/projects/:id/images/:imageId/gates/:tier",
    async (request, reply) => {
      const project = await projectOr404(request.params.id, reply);
      if (!project) return reply;
      await authorize(request, "project.read", { type: "project", id: project.id });
      const env = resolveEnvironment(project.environments, request.params.tier);
      if (!env) return reply.code(404).send({ error: "not_found", message: `the project has no ${request.params.tier} environment` });
      const image = await imageOr404(project.id, request.params.imageId, reply);
      if (!image) return reply;
      const evaluated = await service.evaluate(
        image,
        env.tier,
        environmentNameOf(env),
      );
      if (!evaluated)
        return reply
          .code(409)
          .send({
            error: "no_evidence",
            message: "the image has not been verified yet",
          });
      return {
        ...evaluated.result,
        evidenceAt: image.evidenceAt,
        fresh: service.isFresh(image),
      };
    },
  );

  app.post<{ Params: { id: string; imageId: string } }>(
    "/api/v1/projects/:id/images/:imageId/evaluations",
    async (request, reply) => {
      const project = await projectOr404(request.params.id, reply);
      if (!project) return reply;
      await authorize(request, "project.deploy", { type: "project", id: project.id });
      const input = parse(z.object({ tier: EnvironmentRef }), request.body, reply);
      if (!input) return reply;
      const env = resolveEnvironment(project.environments, input.tier);
      if (!env) return reply.code(400).send({ error: "invalid_request", message: `the project has no ${input.tier} environment` });
      const image = await imageOr404(project.id, request.params.imageId, reply);
      if (!image) return reply;
      return reply
        .code(202)
        .send(
          await gates.enqueueEvaluation(
            actorOf(request),
            image.id,
            env.tier,
            environmentNameOf(env),
          ),
        );
    },
  );

  // -------------------------------------------------------------- promotions

  app.post<{ Params: { id: string } }>(
    "/api/v1/projects/:id/promotions",
    async (request, reply) => {
      const project = await projectOr404(request.params.id, reply);
      if (!project) return reply;
      const parsed = parse(PromotionInput, request.body, reply);
      if (!parsed) return reply;
      const names = project.environments
        .map((e) => environmentNameOf(e))
        .join(", ");
      const target = resolveEnvironment(project.environments, parsed.to);
      if (!target) {
        const ambiguous =
          project.environments.filter((e) => e.tier === parsed.to).length > 1;
        return reply.code(409).send({
          error: "out_of_order",
          message: ambiguous
            ? `the project has several ${parsed.to} environments (${names}); name the one to promote to`
            : `the project has no ${parsed.to} environment; it has ${names}`,
        });
      }
      const to = environmentNameOf(target);
      await authorize(
        request,
        target.tier === "prod" ? "promotion.approve" : "project.deploy",
        { type: "project", id: project.id },
      );
      const image = await imageOr404(project.id, parsed.imageId, reply);
      if (!image) return reply;
      const actor = actorOf(request);

      const from = await gates.currentEnvironment(image.id);
      const expected = nextEnvironment(project.environments, from?.name);
      if (!expected || environmentNameOf(expected) !== to) {
        return reply.code(409).send({
          error: "out_of_order",
          message: expected
            ? `image is in ${from?.name ?? "no environment"}; it can only move to ${environmentNameOf(expected)}`
            : `image is already in ${from?.name ?? "no environment"}, the project's last environment`,
        });
      }

      if (!service.isFresh(image)) {
        const evaluation = await gates.enqueueEvaluation(
          actor,
          image.id,
          target.tier,
          to,
        );
        return reply.code(202).send({
          status: "evaluating",
          evaluationId: evaluation.id,
          message:
            "evidence is missing or stale; the image is being verified again. Retry when the evaluation completes.",
        });
      }

      const { result, thresholds } = (await service.evaluate(
        image,
        target.tier,
        to,
      ))!;
      const evaluation = await gates.recordEvaluation(
        actor,
        image.id,
        result,
        thresholds,
        to,
      );
      const promotion = await gates.recordPromotion(actor, {
        imageId: image.id,
        projectId: project.id,
        fromTier: from?.tier ?? null,
        toTier: target.tier,
        fromEnvironment: from?.name ?? null,
        toEnvironment: to,
        outcome: result.verdict === "pass" ? "admitted" : "blocked",
        blocking: result.blocking,
        checks: result.checks,
      });
      if (result.verdict === "fail") {
        return reply.code(409).send({
          error: "gate_failed",
          message: `promotion to ${to} blocked by ${result.blocking.length} failing check(s)`,
          promotionId: promotion.id,
          evaluationId: evaluation.id,
          blocking: result.blocking,
          checks: result.checks,
        });
      }
      return reply
        .code(201)
        .send({
          promotion,
          evaluationId: evaluation.id,
          checks: result.checks,
        });
    },
  );

  // ---------------------------------------------------------------- waivers

  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/waivers", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "project.read", { type: "project", id: project.id });
    return { items: await gates.listWaivers(project.id) };
  });

  app.post<{ Params: { id: string } }>("/api/v1/projects/:id/waivers", async (request, reply) => {
    const project = await projectOr404(request.params.id, reply);
    if (!project) return reply;
    await authorize(request, "project.deploy", { type: "project", id: project.id });
    const input = parse(WaiverRequestInput, request.body, reply);
    if (!input) return reply;
    const windowError = waiverWindowError(input.expiresAt, new Date());
    if (windowError) return reply.code(400).send({ error: "invalid_request", message: windowError });
    return reply.code(201).send(await gates.requestWaiver(actorOf(request), project.id, input));
  });

  for (const [verb, status] of [
    ["approve", "approved"],
    ["reject", "rejected"],
    ["revoke", "revoked"],
  ] as const) {
    app.post<{ Params: { id: string; waiverId: string } }>(
      `/api/v1/projects/:id/waivers/:waiverId/${verb}`,
      async (request, reply) => {
        const project = await projectOr404(request.params.id, reply);
        if (!project) return reply;
        await authorize(request, "waiver.manage", { type: "project", id: project.id });
        const waiver = UUID.test(request.params.waiverId) ? await gates.getWaiver(request.params.waiverId) : undefined;
        if (!waiver || waiver.projectId !== project.id) return reply.code(404).send({ error: "not_found" });
        const input = parse(WaiverDecisionInput, request.body ?? {}, reply);
        if (!input) return reply;
        const actor = actorOf(request);
        // Four eyes: nobody approves their own exception.
        if (verb === "approve" && waiver.requestedBy === actor.id) {
          return reply.code(403).send({ error: "forbidden", message: "a waiver needs a different person to approve it" });
        }
        return gates.decideWaiver(actor, waiver.id, status, input.note);
      },
    );
  }
}
