import {
  type Action,
  credentialsCommand,
  DEFAULT_SECRETS_NAMESPACE,
  type EnvironmentTier,
  EXTERNAL_SECRETS_CHART_VERSION,
  SECRET_PROVIDERS,
  SecretStoreInput,
  summarizeStore,
  buildStoreProvider,
  keyPrefixFor,
} from "@launchpad/core";
import type { Actor, Repository, Resource, SecretStore, SecretStoreRepository } from "@launchpad/db";
import type { ResolvedSecretStore } from "@launchpad/deploy";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface SecretRouteDeps {
  repo: Repository;
  stores: SecretStoreRepository;
  /** Namespace the External Secrets Operator runs in on every cluster. */
  namespace?: string;
  authorize(request: FastifyRequest, action: Action, resource: Resource): Promise<void>;
  can(request: FastifyRequest, action: Action, resource: Resource): Promise<boolean>;
  actorOf(request: FastifyRequest): Actor;
}

const UUID = /^[0-9a-f-]{36}$/i;

/** The stores a project may use in one tier, resolved for its environment, keyed by store name. */
export async function resolvedStoresFor(
  stores: SecretStoreRepository,
  project: { id: string; slug: string },
  tier: EnvironmentTier,
  namespace = DEFAULT_SECRETS_NAMESPACE,
  /** The environment's name: {tier} in key prefixes becomes it, so environments on one level never share keys. */
  environment: string = tier,
): Promise<Record<string, ResolvedSecretStore>> {
  const target = { project: project.slug, tier, namespace, environment };
  const out: Record<string, ResolvedSecretStore> = {};
  for (const store of await stores.forProject(project.id)) {
    if (!store.tiers.includes(tier)) continue;
    out[store.name] = {
      provider: buildStoreProvider(store, target),
      keyPrefix: keyPrefixFor(store, target),
      refreshInterval: store.refreshInterval,
    };
  }
  return out;
}

function view(store: SecretStore, namespace: string) {
  return { ...store, credentialsCommand: credentialsCommand(store, namespace) ?? null };
}

/** An example of declaring and reading a secret, for agents and the portal. */
function example(store: { name: string; keyHint: string; properties: boolean } | undefined) {
  const name = store?.name ?? "<store>";
  return [
    "secrets:",
    "  - name: stripe",
    `    store: ${name}`,
    "    key: stripe",
    ...(store?.properties ? ["    properties: [api_key]"] : []),
    "services:",
    "  - name: api",
    "    secretEnv:",
    `      STRIPE_KEY: ${store?.properties ? "stripe.api_key" : "stripe"}`,
  ].join("\n");
}

/**
 * Secret stores: admins connect the org's secret managers; projects and their
 * agents see only store names and key prefixes. No route returns or accepts
 * a secret value.
 */
export function registerSecretRoutes(app: FastifyInstance, deps: SecretRouteDeps): void {
  const { repo, stores, authorize, can, actorOf } = deps;
  const namespace = deps.namespace ?? DEFAULT_SECRETS_NAMESPACE;

  function parse(body: unknown, reply: FastifyReply): SecretStoreInput | undefined {
    const parsed = SecretStoreInput.safeParse(body);
    if (parsed.success) return parsed.data;
    void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
    return undefined;
  }

  async function storeOr404(id: string, reply: FastifyReply) {
    const store = UUID.test(id) ? await stores.get(id) : undefined;
    if (!store) void reply.code(404).send({ error: "not_found", message: "secret store not found" });
    return store;
  }

  app.get("/api/v1/secret-providers", async () => ({
    providers: SECRET_PROVIDERS,
    namespace,
    chartVersion: EXTERNAL_SECRETS_CHART_VERSION,
  }));

  // Only the stores the caller can manage: settings such as server URLs stay with admins.
  app.get("/api/v1/secret-stores", async (request) => {
    const all = await stores.list();
    const visible: SecretStore[] = [];
    for (const store of all) if (await can(request, "secret_store.manage", store.scope)) visible.push(store);
    return { stores: visible.map((s) => view(s, namespace)), namespace };
  });

  app.post("/api/v1/secret-stores", async (request, reply) => {
    const input = parse(request.body, reply);
    if (!input) return reply;
    await authorize(request, "secret_store.manage", input.scope);
    const store = await stores.create(actorOf(request), input);
    return reply.code(201).send(view(store, namespace));
  });

  app.get<{ Params: { id: string } }>("/api/v1/secret-stores/:id", async (request, reply) => {
    const store = await storeOr404(request.params.id, reply);
    if (!store) return reply;
    await authorize(request, "secret_store.manage", store.scope);
    return view(store, namespace);
  });

  app.put<{ Params: { id: string } }>("/api/v1/secret-stores/:id", async (request, reply) => {
    const store = await storeOr404(request.params.id, reply);
    if (!store) return reply;
    await authorize(request, "secret_store.manage", store.scope);
    const input = parse(request.body, reply);
    if (!input) return reply;
    // Moving a store needs the right at its new scope too.
    await authorize(request, "secret_store.manage", input.scope);
    return view(await stores.update(actorOf(request), store.id, input), namespace);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/secret-stores/:id", async (request, reply) => {
    const store = await storeOr404(request.params.id, reply);
    if (!store) return reply;
    await authorize(request, "secret_store.manage", store.scope);
    await stores.remove(actorOf(request), store.id);
    return reply.code(204).send();
  });

  app.get<{ Params: { id: string } }>("/api/v1/projects/:id/secret-stores", async (request, reply) => {
    const project = UUID.test(request.params.id) ? await repo.getProject(request.params.id) : undefined;
    if (!project) return reply.code(404).send({ error: "not_found" });
    await authorize(request, "project.read", { type: "project", id: project.id });
    const summaries = (await stores.forProject(project.id)).map((s) => summarizeStore(s, project.slug));
    return {
      stores: summaries,
      example: example(summaries[0]),
      howTo:
        "Declare each secret under secrets with a store and a key relative to the store's prefix, then read it in a service with secretEnv. " +
        "A person puts the value in the secret manager at <keyPrefix><key>; agents never see or handle values.",
    };
  });
}
