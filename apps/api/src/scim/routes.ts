import type { Action } from "@launchpad/core";
import { type Actor, DomainError, type Resource, type ScimRepository } from "@launchpad/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { randomToken, sha256 } from "../auth/crypto.js";
import {
  currentUserInput,
  errorBody,
  GROUP_SCHEMA,
  groupInputFrom,
  groupResource,
  LIST_SCHEMA,
  parseFilter,
  patchGroup,
  patchUser,
  ScimError,
  serviceProviderConfig,
  USER_SCHEMA,
  userInputFrom,
  userResource,
} from "./scim.js";

export interface ScimRouteDeps {
  scim: ScimRepository;
  appUrl: string;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;
const PREFIX = "/scim/v2";
const DOCS = "https://23brewert.github.io/agentic-launchpad/guides/scim/";
const TokenInput = z.object({ name: z.string().trim().min(1).max(80) }).strict();

/**
 * SCIM 2.0 provisioning for the IdP (PingOne, Entra ID, Okta, authentik),
 * under /scim/v2 with its own bearer tokens, plus the admin routes that
 * manage those tokens. Only people with role_binding.manage on the whole
 * install (platform admins) create tokens.
 */
export function registerScimRoutes(app: FastifyInstance, deps: ScimRouteDeps): void {
  const { scim, authorize, actorOf } = deps;
  const base = `${deps.appUrl.replace(/\/$/, "")}${PREFIX}`;

  // ------------------------------------------------------------ admin: tokens
  app.get("/api/v1/admin/scim-tokens", async (request) => {
    await authorize(request, "role_binding.manage", { type: "global" });
    return { tokens: await scim.listTokens(), baseUrl: base };
  });
  app.post("/api/v1/admin/scim-tokens", async (request, reply) => {
    await authorize(request, "role_binding.manage", { type: "global" });
    const parsed = TokenInput.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    const token = `lp_scim_${randomToken()}`;
    const row = await scim.createToken(actorOf(request), parsed.data.name, sha256(token));
    // The only time the token is shown.
    return reply.code(201).send({ id: row.id, name: row.name, createdAt: row.createdAt, token, baseUrl: base });
  });
  app.delete<{ Params: { id: string } }>("/api/v1/admin/scim-tokens/:id", async (request, reply) => {
    await authorize(request, "role_binding.manage", { type: "global" });
    if (!UUID.test(request.params.id) || !(await scim.revokeToken(actorOf(request), request.params.id))) return reply.code(404).send({ error: "not_found" });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------ SCIM itself
  app.register(
    async (scope) => {
      scope.addContentTypeParser(["application/scim+json"], { parseAs: "string" }, (_req, body, done) => {
        try {
          done(null, body ? JSON.parse(body as string) : {});
        } catch {
          done(new ScimError(400, "body is not valid JSON", "invalidSyntax"), undefined);
        }
      });

      scope.addHook("onRequest", async (request, reply) => {
        const match = /^Bearer (lp_scim_[\w-]{20,})$/.exec(request.headers.authorization ?? "");
        const token = match ? await scim.findToken(sha256(match[1]!)) : undefined;
        if (!token) {
          return reply.code(401).header("content-type", "application/scim+json").send(errorBody(401, "a valid SCIM bearer token is required"));
        }
        (request as FastifyRequest & { scimActor?: Actor }).scimActor = { type: "service", id: `scim:${token.name}` };
      });
      scope.setErrorHandler((error, _request, reply) => {
        if (error instanceof ScimError) return send(reply, error.status, errorBody(error.status, error.message, error.scimType));
        if (error instanceof DomainError) {
          const status = error.code === "not_found" ? 404 : error.code === "conflict" ? 409 : 400;
          return send(reply, status, errorBody(status, error.message, status === 409 ? "uniqueness" : undefined));
        }
        reply.log.error({ err: error }, "SCIM request failed");
        return send(reply, 500, errorBody(500, "internal error"));
      });
      const who = (request: FastifyRequest): Actor => (request as FastifyRequest & { scimActor?: Actor }).scimActor!;
      const send = (reply: FastifyReply, status: number, body: unknown) => reply.code(status).header("content-type", "application/scim+json").send(body);
      const list = (resources: unknown[], query: { startIndex?: string; count?: string }) => {
        const start = Math.max(1, Number(query.startIndex ?? 1) || 1);
        const count = Math.min(200, Math.max(0, Number(query.count ?? 100) || 0));
        const page = resources.slice(start - 1, start - 1 + count);
        return { schemas: [LIST_SCHEMA], totalResults: resources.length, startIndex: start, itemsPerPage: page.length, Resources: page };
      };
      const idOr404 = (id: string) => {
        if (!UUID.test(id)) throw new ScimError(404, "not found");
        return id;
      };

      scope.get("/ServiceProviderConfig", async (_req, reply) => send(reply, 200, serviceProviderConfig(DOCS)));
      scope.get("/ResourceTypes", async (_req, reply) =>
        send(reply, 200, {
          schemas: [LIST_SCHEMA],
          totalResults: 2,
          Resources: [
            { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User", endpoint: "/Users", schema: USER_SCHEMA },
            { schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "Group", name: "Group", endpoint: "/Groups", schema: GROUP_SCHEMA },
          ],
        }),
      );
      scope.get("/Schemas", async (_req, reply) =>
        send(reply, 200, {
          schemas: [LIST_SCHEMA],
          totalResults: 2,
          Resources: [
            { id: USER_SCHEMA, name: "User", attributes: ["userName", "externalId", "name", "displayName", "emails", "active", "groups"].map((name) => ({ name })) },
            { id: GROUP_SCHEMA, name: "Group", attributes: ["displayName", "externalId", "members"].map((name) => ({ name })) },
          ],
        }),
      );

      // Users
      scope.get<{ Querystring: { filter?: string; startIndex?: string; count?: string } }>("/Users", async (request, reply) => {
        const f = parseFilter(request.query.filter, ["userName", "externalId", "emails.value"]);
        const rows = await scim.listUsers({ ...(f?.userName ? { userName: f.userName } : {}), ...(f?.externalId ? { externalId: f.externalId } : {}), ...(f?.["emails.value"] ? { email: f["emails.value"] } : {}) });
        return send(reply, 200, list(rows.map((u) => userResource(u, base)), request.query));
      });
      scope.get<{ Params: { id: string } }>("/Users/:id", async (request, reply) => {
        const user = await scim.getUser(idOr404(request.params.id));
        if (!user) throw new ScimError(404, "user not found");
        return send(reply, 200, userResource(user, base));
      });
      scope.post("/Users", async (request, reply) => {
        const input = userInputFrom(request.body);
        if ((await scim.listUsers({ userName: input.userName })).length) throw new ScimError(409, `userName ${input.userName} already exists`, "uniqueness");
        return send(reply, 201, userResource(await scim.createUser(who(request), input), base));
      });
      scope.put<{ Params: { id: string } }>("/Users/:id", async (request, reply) => {
        const current = await scim.getUser(idOr404(request.params.id));
        if (!current) throw new ScimError(404, "user not found");
        const input = userInputFrom(request.body, { ...currentUserInput(current), active: true });
        return send(reply, 200, userResource(await scim.replaceUser(who(request), current.id, input), base));
      });
      scope.patch<{ Params: { id: string } }>("/Users/:id", async (request, reply) => {
        const current = await scim.getUser(idOr404(request.params.id));
        if (!current) throw new ScimError(404, "user not found");
        const input = patchUser(currentUserInput(current), request.body);
        return send(reply, 200, userResource(await scim.replaceUser(who(request), current.id, input), base));
      });
      scope.delete<{ Params: { id: string } }>("/Users/:id", async (request, reply) => {
        if (!(await scim.deleteUser(who(request), idOr404(request.params.id)))) throw new ScimError(404, "user not found");
        return reply.code(204).send();
      });

      // Groups
      scope.get<{ Querystring: { filter?: string; startIndex?: string; count?: string; excludedAttributes?: string } }>("/Groups", async (request, reply) => {
        const f = parseFilter(request.query.filter, ["displayName", "externalId"]);
        const rows = await scim.listGroups({ ...(f?.displayName ? { displayName: f.displayName } : {}), ...(f?.externalId ? { externalId: f.externalId } : {}) });
        const withMembers = !/members/i.test(request.query.excludedAttributes ?? "");
        return send(reply, 200, list(rows.map((g) => groupResource(g, base, withMembers)), request.query));
      });
      scope.get<{ Params: { id: string } }>("/Groups/:id", async (request, reply) => {
        const group = await scim.getGroup(idOr404(request.params.id));
        if (!group) throw new ScimError(404, "group not found");
        return send(reply, 200, groupResource(group, base));
      });
      scope.post("/Groups", async (request, reply) => send(reply, 201, groupResource(await scim.createGroup(who(request), groupInputFrom(request.body)), base)));
      scope.put<{ Params: { id: string } }>("/Groups/:id", async (request, reply) =>
        send(reply, 200, groupResource(await scim.replaceGroup(who(request), idOr404(request.params.id), groupInputFrom(request.body)), base)),
      );
      scope.patch<{ Params: { id: string } }>("/Groups/:id", async (request, reply) => {
        const current = await scim.getGroup(idOr404(request.params.id));
        if (!current) throw new ScimError(404, "group not found");
        const next = patchGroup({ displayName: current.displayName, externalId: current.externalId, members: current.members }, request.body);
        const saved = await scim.replaceGroup(who(request), current.id, next);
        return send(reply, 200, groupResource(saved, base));
      });
      scope.delete<{ Params: { id: string } }>("/Groups/:id", async (request, reply) => {
        if (!(await scim.deleteGroup(who(request), idOr404(request.params.id)))) throw new ScimError(404, "group not found");
        return reply.code(204).send();
      });
    },
    { prefix: PREFIX },
  );
}
