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
  RegistryCredentialInput,
  registryCovers,
  type RegistryCredentialSummary,
} from "@launchpad/core";
import type { Actor, RegistryCredential, RegistryCredentialRepository, Repository, Resource, SecretStore, SecretStoreRepository } from "@launchpad/db";
import type { ResolvedRegistryCredential, ResolvedSecretStore } from "@launchpad/deploy";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

export interface SecretRouteDeps {
  repo: Repository;
  stores: SecretStoreRepository;
  /** Private registry credentials; their routes exist only when this is set. */
  registries?: RegistryCredentialRepository;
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

export class RegistryCredentialError extends Error {
  constructor(
    message: string,
    readonly credential: string,
  ) {
    super(message);
  }
}

/**
 * The registry credentials a project pulls with in one tier, each with its
 * store resolved for the environment. Only credentials covering one of the
 * images are returned. A credential whose store the project cannot use in
 * this tier is an error, so a deploy never goes out with a pull that fails.
 */
export async function resolvedRegistryCredentialsFor(
  registries: RegistryCredentialRepository,
  stores: SecretStoreRepository,
  project: { id: string; slug: string },
  tier: EnvironmentTier,
  images: string[],
  namespace = DEFAULT_SECRETS_NAMESPACE,
  environment: string = tier,
): Promise<ResolvedRegistryCredential[]> {
  const usable = (await registries.forProject(project.id)).filter(
    (c) => c.tiers.includes(tier) && images.some((image) => registryCovers(c.registry, image)),
  );
  if (!usable.length) return [];
  const resolved = await resolvedStoresFor(stores, project, tier, namespace, environment);
  return usable.map((c) => {
    const store = resolved[c.store];
    if (!store) {
      throw new RegistryCredentialError(
        `registry credential ${c.name} reads from secret store ${c.store}, which this project cannot use in ${environment}`,
        c.name,
      );
    }
    return { name: c.name, registry: c.registry, storeName: c.store, store, key: c.key, usernameProperty: c.usernameProperty, passwordProperty: c.passwordProperty };
  });
}

export function summarizeRegistryCredential(c: RegistryCredential): RegistryCredentialSummary {
  return { name: c.name, description: c.description, registry: c.registry, tiers: c.tiers, scope: c.scope.type };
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
    const registryCredentials = deps.registries ? (await deps.registries.forProject(project.id)).map(summarizeRegistryCredential) : [];
    return {
      stores: summaries,
      registryCredentials,
      example: example(summaries[0]),
      howTo:
        "Declare each secret under secrets with a store and a key relative to the store's prefix, then read it in a service with secretEnv. " +
        "A person puts the value in the secret manager at <keyPrefix><key>; agents never see or handle values.",
    };
  });

  if (deps.registries) registerRegistryCredentialRoutes(app, deps, deps.registries, stores);
}

/**
 * Private registry credentials: admins point at a username and token held in
 * a secret store. Deploys sync them into a pull secret; no route takes or
 * returns the values.
 */
function registerRegistryCredentialRoutes(
  app: FastifyInstance,
  deps: SecretRouteDeps,
  registries: RegistryCredentialRepository,
  stores: SecretStoreRepository,
): void {
  const { authorize, can, actorOf } = deps;

  async function parse(body: unknown, reply: FastifyReply): Promise<RegistryCredentialInput | undefined> {
    const parsed = RegistryCredentialInput.safeParse(body);
    if (!parsed.success) {
      void reply.code(400).send({ error: "invalid_request", issues: parsed.error.issues });
      return undefined;
    }
    if (!(await stores.list()).some((s) => s.name === parsed.data.store)) {
      void reply.code(400).send({
        error: "unknown_store",
        message: `no secret store named ${parsed.data.store}; connect it under Secret stores first`,
      });
      return undefined;
    }
    return parsed.data;
  }

  async function credentialOr404(id: string, reply: FastifyReply) {
    const credential = UUID.test(id) ? await registries.get(id) : undefined;
    if (!credential) void reply.code(404).send({ error: "not_found", message: "registry credential not found" });
    return credential;
  }

  app.get("/api/v1/registry-credentials", async (request) => {
    const visible: RegistryCredential[] = [];
    for (const c of await registries.list()) if (await can(request, "secret_store.manage", c.scope)) visible.push(c);
    return { credentials: visible };
  });

  app.post("/api/v1/registry-credentials", async (request, reply) => {
    const input = await parse(request.body, reply);
    if (!input) return reply;
    await authorize(request, "secret_store.manage", input.scope);
    return reply.code(201).send(await registries.create(actorOf(request), input));
  });

  app.get<{ Params: { id: string } }>("/api/v1/registry-credentials/:id", async (request, reply) => {
    const credential = await credentialOr404(request.params.id, reply);
    if (!credential) return reply;
    await authorize(request, "secret_store.manage", credential.scope);
    return credential;
  });

  app.put<{ Params: { id: string } }>("/api/v1/registry-credentials/:id", async (request, reply) => {
    const credential = await credentialOr404(request.params.id, reply);
    if (!credential) return reply;
    await authorize(request, "secret_store.manage", credential.scope);
    const input = await parse(request.body, reply);
    if (!input) return reply;
    await authorize(request, "secret_store.manage", input.scope);
    return registries.update(actorOf(request), credential.id, input);
  });

  app.delete<{ Params: { id: string } }>("/api/v1/registry-credentials/:id", async (request, reply) => {
    const credential = await credentialOr404(request.params.id, reply);
    if (!credential) return reply;
    await authorize(request, "secret_store.manage", credential.scope);
    await registries.remove(actorOf(request), credential.id);
    return reply.code(204).send();
  });
}
