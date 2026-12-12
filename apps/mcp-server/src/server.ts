import { CreateCostCenterInput, CreateOrgUnitInput, CreateProjectInput, EnvironmentRef, LAUNCHPAD_VERSION } from "@launchpad/core";
import { configReference } from "@launchpad/deploy";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type ApiClient, type ApiResult, describeApiError, toolContext } from "./api-client.js";
import type { Skill } from "./skills.js";

const INSTRUCTIONS = `Agentic Launchpad builds, checks and deploys apps inside your organization's policies.
It works with any language or runtime: anything that runs in a container.

Typical flow:
0. get_server_info shows this server's version. If a tool behaves differently from what a skill describes, the
   connection may predate an upgrade: reconnect the MCP server to load the new tools and skills.
1. Call whoami to see who you act as. You only get that developer's permissions.
2. Call list_skills and load the "launchpad-workflow" skill for the full process, or "onboard-existing-app" when the code already exists.
   Then call list_company_context (with projectId once the project exists) and read every document marked required with
   get_context_document before writing code, config or user-facing text: they are the company's own design guidelines,
   security rules and language style. Follow them in everything you produce, and read the reference documents when the
   work touches their subject.
3. Find the team with list_org_units (kind "team") and a cost center with list_cost_centers.
   On a new install these may be empty: an org admin can create them with create_org_unit
   (company, then departments, then teams) and create_cost_center. Ask the user for real names first.
4. Create the project with create_project. It gets the company's default environments (list_company_environments shows them);
   pass environments to choose others. Promotion moves to the next environment the project has.
5. Make the app compliant: read get_policy, get_service_catalog and get_config_reference (every launchpad.yaml
   field, routing between services, examples), write or fix the Dockerfile and launchpad.yaml, then call
   validate_config and check_compliance with the files until it reports compliant: true. Never guess a field:
   every issue comes with a fix. For more than one service (front end and API, workers), load "multi-service-app".
   Write the project's renovate.json from get_renovate_config and pass projectId to check_compliance so the
   upgrade policy is checked too.
   For an app that already exists, load the "onboard-existing-app" skill first: change only what policy
   requires and keep the app's behavior.
6. Ship: the developer or CI builds, signs and pushes the image. Then register_image, check get_gate_status,
   promote one environment at a time, and deploy. Load the "ship-a-release" skill for details.
7. Before deploying to a new environment or scaling up, call get_budget_status. If a budget is over or at risk,
   tell the user and let them decide. Also call check_placement with the spec: if the cluster is too full, tell
   the user and offer the alternatives. Never work around a refusal; see the "check-capacity-before-deploy" skill.
   An environment that is not placed yet goes on check_placement's recommended cluster (cheapest with room and the
   traits in placement.requires) through place_environment, unless the user picks another.
8. Environments can be hibernated by auto-teardown when idle or when a project's renewal lapses. get_lifecycle
   says why; ask the user before renew_project, and use wake_environment or deploy to bring one back.
9. Never write credentials (passwords, tokens, API keys) into code, Dockerfiles, launchpad.yaml env or chat.
   Call list_secret_stores, declare each one under secrets in launchpad.yaml with a store and key, read it
   with secretEnv, and ask the user to put the value in their secret manager at the key prefix shown.
   You never see or handle secret values.
10. Some deploys wait for a person. A deploy answered with an approval (often prod) is held until someone approves
   it in the portal; give the user the link and follow it with get_approval. A deploy refused with inputs_required
   needs plain settings that only a person enters: show the user the list from get_environment_inputs and the
   portal link. If Launchpad says agents are paused or an action is human-only, stop and tell the user.

Never guess ids. Read them from the list tools. If a call is not allowed, tell the user which role they need instead of retrying.`;

const UUID = z.string().uuid();

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function fromApi(result: ApiResult, ok: (body: unknown) => unknown = (b) => b): CallToolResult {
  return result.status >= 200 && result.status < 300 ? json(ok(result.body)) : failure(describeApiError(result));
}

const items = (body: unknown) => (body as { items: unknown[] }).items;

/**
 * Builds the Launchpad MCP server for one request. Tools that touch org data
 * go through the REST API with the caller's token, so the API's RBAC checks
 * and audit log apply to agents exactly as they do to people.
 */
export function createMcpServer(skills: Skill[], api?: ApiClient): McpServer {
  const server = new McpServer({ name: "agentic-launchpad", version: LAUNCHPAD_VERSION }, { instructions: INSTRUCTIONS });
  const serverInfo = { name: "agentic-launchpad", version: LAUNCHPAD_VERSION, imageVersion: process.env.LAUNCHPAD_IMAGE_VERSION ?? "dev" };
  // Every tool runs with its name in context, so API calls carry it into the audit log.
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: unknown, cb: (...args: unknown[]) => unknown) =>
    register(name, config as never, ((...args: unknown[]) => toolContext.run(name, () => cb(...args))) as never)) as typeof server.registerTool;
  const byName = new Map(skills.map((skill) => [skill.name, skill]));

  server.registerTool(
    "get_server_info",
    {
      title: "Server info",
      description:
        "Returns this MCP server's version and image version, and the number of skills it loaded. If a tool or skill behaves as an older version would, reconnect: the connection predates an upgrade.",
      annotations: { readOnlyHint: true },
    },
    async () => json({ ...serverInfo, skills: skills.length }),
  );

  server.registerTool(
    "list_skills",
    {
      title: "List skills",
      description: "Lists the org-approved skills an agent can load, with a one-line description of each.",
      annotations: { readOnlyHint: true },
    },
    async () => json(skills.map(({ name, description }) => ({ name, description }))),
  );

  server.registerTool(
    "get_skill",
    {
      title: "Get skill",
      description: "Returns the full instructions of one skill by name.",
      inputSchema: { name: z.string().describe("Skill name from list_skills") },
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const skill = byName.get(name);
      return skill ? { content: [{ type: "text", text: skill.body }] } : failure(`No skill named ${name}`);
    },
  );

  server.registerResource(
    "skill",
    new ResourceTemplate("skill://{name}", {
      list: async () => ({
        resources: skills.map((skill) => ({
          uri: `skill://${skill.name}`,
          name: skill.name,
          description: skill.description,
          mimeType: "text/markdown",
        })),
      }),
    }),
    { title: "Org skill", mimeType: "text/markdown" },
    async (uri, { name }) => {
      const skill = byName.get(String(name));
      if (!skill) throw new Error(`No skill named ${String(name)}`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: skill.body }] };
    },
  );

  const reference = configReference();
  server.registerTool(
    "get_config_reference",
    {
      title: "Get launchpad.yaml reference",
      description:
        "Returns the full launchpad.yaml reference, generated from the schema validate_config uses: every field at every " +
        "depth with its type, whether it is required, its default, allowed values and an example; what the platform sets " +
        "instead of the file (HTTPS and certificates, hostnames, namespaces, ingress class); how services call each other " +
        "(http://<name>, LAUNCHPAD_<NAME>_URL); how ingress hosts and paths route; common app shapes; a JSON Schema and " +
        "worked examples. Read it before writing launchpad.yaml instead of guessing fields.",
      inputSchema: {
        part: z
          .enum(["all", "reference", "examples", "schema"])
          .default("all")
          .describe("all, or only the markdown reference, the examples, or the JSON Schema"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ part }) => {
      if (part === "reference") return { content: [{ type: "text", text: reference.reference }] };
      if (part === "examples") return json(reference.examples);
      if (part === "schema") return json(reference.jsonSchema);
      return {
        content: [
          { type: "text", text: reference.reference },
          ...reference.examples.map((e) => ({ type: "text" as const, text: `## Example: ${e.name}\n\n${e.description}\n\n\`\`\`yaml\n${e.yaml}\`\`\`` })),
        ],
      };
    },
  );

  server.registerResource(
    "config-reference",
    "launchpad://config/reference",
    { title: "launchpad.yaml reference", description: "Every launchpad.yaml field, routing rules and examples.", mimeType: "text/markdown" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: reference.reference }] }),
  );

  server.registerResource(
    "config-schema",
    "launchpad://config/schema.json",
    { title: "launchpad.yaml JSON Schema", mimeType: "application/schema+json" },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: "application/schema+json", text: JSON.stringify(reference.jsonSchema, null, 2) }] }),
  );

  if (!api) return server;

  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Shows the developer this agent acts for: email, name and IdP groups. Permissions come from their roles.",
      annotations: { readOnlyHint: true },
    },
    async () => fromApi(await api.get("/api/v1/me"), (body) => ({ ...(body as object), server: serverInfo })),
  );

  server.registerTool(
    "list_org_units",
    {
      title: "List org units",
      description:
        'Lists the company, departments and teams with their ids and parent ids. Projects belong to a team (kind "team").',
      inputSchema: {
        kind: z.enum(["company", "department", "team"]).optional().describe("Only return units of this kind"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ kind }) =>
      fromApi(await api.get("/api/v1/org-units"), (body) => {
        const units = items(body) as Array<{ kind: string }>;
        return kind ? units.filter((u) => u.kind === kind) : units;
      }),
  );

  server.registerTool(
    "list_cost_centers",
    {
      title: "List cost centers",
      description: "Lists cost centers by code. Every project is charged to one.",
      annotations: { readOnlyHint: true },
    },
    async () => fromApi(await api.get("/api/v1/cost-centers"), items),
  );

  server.registerTool(
    "create_org_unit",
    {
      title: "Create org unit",
      description:
        "Creates the company (no parent), a department (parent: company or department) or a team (parent: department). " +
        "Needs the org admin role on the parent. Confirm names with the user first.",
      inputSchema: {
        kind: CreateOrgUnitInput.shape.kind,
        slug: CreateOrgUnitInput.shape.slug.describe("Lowercase letters, digits and hyphens"),
        name: CreateOrgUnitInput.shape.name,
        parentId: UUID.optional().describe("Parent org unit id from list_org_units; omit only for the company"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => fromApi(await api.post("/api/v1/org-units", input)),
  );

  server.registerTool(
    "create_cost_center",
    {
      title: "Create cost center",
      description: "Creates a cost center owned by an org unit. Projects are charged to it by code.",
      inputSchema: {
        code: CreateCostCenterInput.shape.code,
        name: CreateCostCenterInput.shape.name,
        ownerUnitId: UUID.describe("Owning org unit id from list_org_units"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => fromApi(await api.post("/api/v1/cost-centers", input)),
  );

  server.registerTool(
    "get_policy",
    {
      title: "Get org policy",
      description:
        "Returns the platform's build and runtime rules, how each cluster serves environments (routing: base domain, " +
        "ingress class, whether it serves HTTPS and redirects HTTP, whether ingress.stripPath and public TCP/UDP ports work), the org's allowed base images (with how they match), " +
        "the signers images and attestations must be signed by (signing.trusted), and (with projectId) the quality, " +
        "security and reliability thresholds per environment. Read this before writing a Dockerfile or a CI pipeline.",
      inputSchema: { projectId: UUID.optional().describe("Project id, to include its gate thresholds") },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => {
      const policy = await api.get("/api/v1/policy");
      if (policy.status !== 200 || !projectId) return fromApi(policy);
      const thresholds = await api.get(`/api/v1/projects/${projectId}/thresholds`);
      if (thresholds.status !== 200) return fromApi(thresholds);
      return json({ ...(policy.body as object), thresholds: thresholds.body });
    },
  );

  server.registerTool(
    "get_service_catalog",
    {
      title: "Get service catalog",
      description:
        "Lists the managed services (PostgreSQL, Redis, object storage) an app can declare under dependencies in " +
        "launchpad.yaml, with the environment variables each one injects. Use these instead of running databases yourself.",
      annotations: { readOnlyHint: true },
    },
    async () => fromApi(await api.get("/api/v1/catalog")),
  );

  server.registerTool(
    "validate_config",
    {
      title: "Validate launchpad.yaml",
      description:
        "Validates launchpad.yaml text. Invalid: each issue has a path, a message and usually a fix (including the " +
        "Launchpad name for fields borrowed from Compose or Kubernetes). Valid: warnings point out routing mistakes, " +
        "such as calling another service on localhost or its container port.",
      inputSchema: { text: z.string().max(262_144).describe("The full contents of launchpad.yaml") },
      annotations: { readOnlyHint: true },
    },
    async ({ text }) => fromApi(await api.post("/api/v1/config/validate", { text })),
  );

  server.registerTool(
    "check_compliance",
    {
      title: "Check compliance",
      description:
        "Checks an app's Dockerfiles (or Containerfiles), .dockerignore and launchpad.yaml against platform policy and " +
        "the org's allowed base images. Works for any language. Returns findings with a file, line and a concrete fix. " +
        "Send the files' current contents keyed by repository path; fix every error, then check again until compliant is true.",
      inputSchema: {
        files: z
          .record(z.string(), z.string())
          .describe('Repository path to file contents, for example {"Dockerfile": "...", "launchpad.yaml": "...", ".dockerignore": "...", "renovate.json": "..."}'),
        projectId: UUID.optional().describe(
          "Project id. With it, renovate.json is also checked against the project's upgrade policy, so include it in files",
        ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ files, projectId }) => fromApi(await api.post("/api/v1/compliance/check", { files, ...(projectId && { projectId }) })),
  );

  server.registerTool(
    "get_renovate_config",
    {
      title: "Get Renovate config",
      description:
        "Returns the renovate.json a project's repository must carry, rendered from the org's upgrade policy with the " +
        "team and project overrides applied: release-age hold, which upgrades merge on their own (patch-level security " +
        "fixes by default), OSV and GitHub vulnerability alerts, schedule and grouping. Write `content` to `path` " +
        "unchanged, set branch protection to require `requiredStatusChecks`, then run check_compliance with projectId.",
      inputSchema: { projectId: UUID.describe("Project id from list_projects") },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) =>
      fromApi(await api.get(`/api/v1/projects/${projectId}/renovate-config`), (body) => {
        const b = body as { path: string; content: string; requiredStatusChecks: unknown; policy: unknown; violations: unknown[] };
        return { path: b.path, content: b.content, requiredStatusChecks: b.requiredStatusChecks, policy: b.policy, violations: b.violations };
      }),
  );

  server.registerTool(
    "list_projects",
    {
      title: "List projects",
      description: "Lists the projects this developer can read.",
      annotations: { readOnlyHint: true },
    },
    async () => fromApi(await api.get("/api/v1/projects"), items),
  );

  server.registerTool(
    "get_project",
    {
      title: "Get project",
      description: "Returns one project with its environments: each has a name (for example uat), a label and the level it sits on (dev, test, stage or prod).",
      inputSchema: { projectId: UUID.describe("Project id from list_projects") },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => fromApi(await api.get(`/api/v1/projects/${projectId}`)),
  );

  server.registerTool(
    "create_project",
    {
      title: "Create project",
      description:
        "Creates a project for an app in a team, charged to a cost center, with the company's default environments " +
        "(see list_company_environments) or the ones named in environments, any number and several on one level if wanted. " +
        "Works for any language or runtime. Confirm the name, team and cost center with the user first. " +
        "Launchpad checks it can read the repository and returns the result as repoAccess; where the company requires it, " +
        "a repository it cannot read is refused with repo_not_accessible.",
      inputSchema: {
        slug: CreateProjectInput.shape.slug.describe("2 to 30 lowercase letters, digits and hyphens, starting with a letter, for example orders-api. It is also metadata.name in launchpad.yaml"),
        name: CreateProjectInput.shape.name.describe("Human-readable name"),
        teamId: UUID.describe("Id of an org unit of kind team, from list_org_units"),
        costCenter: CreateProjectInput.shape.costCenter.describe("Cost center code from list_cost_centers"),
        repoUrl: CreateProjectInput.shape.repoUrl.describe("Source repository URL (GitHub, GitLab or Bitbucket). HTTPS or an SSH remote such as git@github.com:owner/repo.git; SSH is stored as HTTPS."),
        environments: CreateProjectInput.shape.environments.describe(
          "Optional company environment names, for example [\"dev\", \"prod\"]. Leave out for the company defaults.",
        ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => fromApi(await api.post("/api/v1/projects", input)),
  );

  server.registerTool(
    "check_repo_access",
    {
      title: "Check source repository access",
      description:
        "Checks again that Launchpad can read the project's source repository (metadata only, never code) and returns the " +
        "result: accessible, not_found, changed (a different repository now sits at the URL), unsupported_host or error, with " +
        "its visibility. GitHub, GitLab and Bitbucket are checked. get_project shows the last result as repoAccess. When it is " +
        "not_found for a private repository, ask an admin to install Launchpad's GitHub App on it or grant its GitHub, GitLab or " +
        "Bitbucket source check token read access, then check again. Only a person " +
        "can change the repository URL, in the portal.",
      inputSchema: { projectId: UUID.describe("Project id from list_projects") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ projectId }) => fromApi(await api.post(`/api/v1/projects/${projectId}/repo-check`, {})),
  );

  server.registerTool(
    "list_company_environments",
    {
      title: "List company environments",
      description:
        "The environments the company offers projects: name, label, level (dev, test, stage or prod) and whether new " +
        "projects get it by default. Gates, quotas, placement and protections follow the level, so uat on the stage level " +
        "is treated like stage. The list order is the promotion order. Tools that take an environment accept its name, or its level " +
        "when the project has only one environment on that level.",
      annotations: { readOnlyHint: true },
    },
    async () => fromApi(await api.get("/api/v1/environments")),
  );

  server.registerTool(
    "add_environment",
    {
      title: "Add an environment to a project",
      description:
        "Adds one of the company's environments (list_company_environments) to a project. It takes its place in the company's promotion order.",
      inputSchema: {
        projectId: UUID.describe("Project id from list_projects"),
        name: z.string().min(1).max(20).describe("Company environment name"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ projectId, name }) => fromApi(await api.post(`/api/v1/projects/${projectId}/environments`, { name })),
  );

  // An environment by its project name (uat) or its level (stage).
  const TIER = EnvironmentRef.describe(
    "Environment name, such as uat. A level (dev, test, stage or prod) works when the project has one environment on it",
  );
  const PROJECT = UUID.describe("Project id from list_projects");
  const IMAGE = UUID.describe("Image id from register_image or list_images");

  server.registerTool(
    "register_image",
    {
      title: "Register image",
      description:
        "Registers a built, pushed image with a project so the platform can verify it (signature, provenance, SBOM, " +
        "vulnerabilities, base image) for dev. The reference needs a semantic version tag and the digest: " +
        "registry/repo:1.4.2@sha256:... (latest or main may also be on the image, but are never registered). " +
        "Images are built on the developer's machine or in CI, never by Launchpad.",
      inputSchema: {
        projectId: PROJECT,
        ref: z.string().describe("Version tag and digest, for example ghcr.io/example/orders:1.4.2@sha256:<64 hex>"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ projectId, ref }) => fromApi(await api.post(`/api/v1/projects/${projectId}/images`, { ref })),
  );

  server.registerTool(
    "list_images",
    {
      title: "List images",
      description: "Lists a project's registered images with the environment each one has reached.",
      inputSchema: { projectId: PROJECT },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => fromApi(await api.get(`/api/v1/projects/${projectId}/images`), items),
  );

  server.registerTool(
    "get_image",
    {
      title: "Get image",
      description:
        "Returns one image with its verification evidence, gate evaluations and promotion history. While verification is " +
        "pending, verification says how many evaluations are queued ahead and whether the gate worker looks stopped (workerSilent).",
      inputSchema: { projectId: PROJECT, imageId: IMAGE },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, imageId }) => fromApi(await api.get(`/api/v1/projects/${projectId}/images/${imageId}`)),
  );

  server.registerTool(
    "get_gate_status",
    {
      title: "Get gate status",
      description:
        "Evaluates the quality, security and reliability gate for an image and environment from stored evidence, " +
        "without promoting. Returns the verdict, each check, and the blocking ones. Call before promote.",
      inputSchema: { projectId: PROJECT, imageId: IMAGE, tier: TIER },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, imageId, tier }) =>
      fromApi(await api.get(`/api/v1/projects/${projectId}/images/${imageId}/gates/${tier}`)),
  );

  server.registerTool(
    "promote",
    {
      title: "Promote image",
      description:
        "Moves an image to the next environment (dev, then test, stage, prod) if its gate passes. " +
        "A blocked promotion returns the failing checks: fix the cause and build a new image rather than retrying. " +
        "If evidence is stale it is re-verified first; call again after a short wait. Promoting to prod needs the " +
        "promotion approver role. Confirm with the user before promoting to stage or prod.",
      inputSchema: { projectId: PROJECT, imageId: IMAGE, to: TIER.describe("The next environment for this image") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ projectId, imageId, to }) =>
      fromApi(await api.post(`/api/v1/projects/${projectId}/promotions`, { imageId, to })),
  );

  server.registerTool(
    "get_environments",
    {
      title: "Get environments",
      description:
        "Shows each environment of a project: the cluster it is placed on, what is running, health and URLs reported " +
        "by the cluster agent. When runtime monitoring is on it also has traffic (source, lastRequestAt, requests24h) " +
        "and runtime: Tetragon findings by severity and rule over the window, coverageHours watched, and Hubble " +
        "policy drops. Missing traffic or runtime means unknown, not idle or clean. Prod gates can require a clean " +
        "runtime soak in stage (reliability.runtime_soak_hours, security.runtime_findings_high). A service with a canary " +
        "or blue-green rollout has rollout: strategy, phase, step of steps, weight (share of traffic or pods on the new " +
        "version), paused and aborted; promote or abort it with control_rollout.",
      inputSchema: { projectId: PROJECT },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => fromApi(await api.get(`/api/v1/projects/${projectId}/environments`)),
  );

  server.registerTool(
    "estimate_cost",
    {
      title: "Estimate cost",
      description:
        "What launchpad.yaml would cost a month in one environment, from its resource requests, replicas and storage at the " +
        "company's rates, without deploying. Use it before raising replicas or resources, and when a deploy is refused with " +
        "budget_cap_exceeded. previousMonthly is the estimate of what the environment runs now.",
      inputSchema: {
        projectId: UUID.describe("Project id from list_projects"),
        tier: z.string().min(1).describe("Environment name, for example dev or uat, or its level"),
        spec: z.string().min(1).describe("The full launchpad.yaml"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, tier, spec }) => fromApi(await api.post(`/api/v1/projects/${projectId}/environments/${encodeURIComponent(tier)}/estimate`, { spec })),
  );

  server.registerTool(
    "deploy",
    {
      title: "Deploy environment",
      description:
        "Deploys launchpad.yaml to one environment. Each service runs the newest image the gates admitted to that " +
        "environment, pinned by digest; the rendered manifests are committed to the GitOps repository and Fleet " +
        "applies them. Promote an image to the environment first. Confirm with the user before deploying stage or prod. " +
        "Deploys to tiers in the agent policy (prod by default) are held for a person's approval: the answer then holds an " +
        "approval id and link instead of a commit. Refused with inputs_required when a person must first set values the spec declares under inputs, " +
        "and with operators_missing (plus Helm install commands for a cluster admin) when the cluster lacks an operator a dependency needs. " +
        "The answer has costEstimate, the monthly cost at the spec's requests. Refused with budget_cap_exceeded when the increase " +
        "would take a hard-capped budget over this month: lower replicas or resources, or tell the user; only a person can go over a cap. " +
        "The answer has a runId: follow it with get_deployment until the rollout succeeds or fails. unchanged true means Git " +
        "already had these files, so Fleet has nothing new to apply.",
      inputSchema: {
        projectId: PROJECT,
        tier: TIER,
        spec: z.string().max(262_144).describe("The full contents of launchpad.yaml"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ projectId, tier, spec }) =>
      fromApi(await api.post(`/api/v1/projects/${projectId}/environments/${tier}/deploy`, { spec })),
  );

  server.registerTool(
    "get_approval",
    {
      title: "Get approval",
      description:
        "State of a request that waits for a person, such as a prod deploy: pending, approved, rejected, expired, " +
        "executed or failed. Once approved, Launchpad runs the deploy itself; never send it again while it is pending.",
      inputSchema: { approvalId: UUID.describe("Approval id from the deploy answer") },
      annotations: { readOnlyHint: true },
    },
    async ({ approvalId }) => fromApi(await api.get(`/api/v1/agent-approvals/${approvalId}`)),
  );

  server.registerTool(
    "list_approvals",
    {
      title: "List approvals",
      description: "Requests waiting for a person, in projects the user can read. Pass state to see past ones.",
      inputSchema: {
        state: z.enum(["pending", "approved", "rejected", "expired", "executed", "failed"]).optional().describe("Default: all"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ state }) => fromApi(await api.get(`/api/v1/agent-approvals${state ? `?state=${state}` : ""}`), items),
  );

  server.registerTool(
    "get_environment_inputs",
    {
      title: "Get environment inputs",
      description:
        "The inputs an environment's launchpad.yaml declared and whether a person has set each one. Only a person can " +
        "set them, in the portal; show the user what is missing and why it is needed. Inputs are plain settings, never credentials.",
      inputSchema: { projectId: PROJECT, tier: TIER },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, tier }) => fromApi(await api.get(`/api/v1/projects/${projectId}/environments/${tier}/inputs`), items),
  );

  const MONTH = z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional()
    .describe("Month as YYYY-MM (UTC). Defaults to the current month");

  server.registerTool(
    "get_costs",
    {
      title: "Get spend",
      description:
        "Month-to-date spend from OpenCost with a linear forecast to month end. With projectId: that project's spend by " +
        "environment and day, and every budget that governs it. Without: spend by department, team, cost center and " +
        "project, limited to what the token owner may see.",
      inputSchema: { projectId: PROJECT.optional(), month: MONTH },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, month }) => {
      const query = month ? `?month=${month}` : "";
      return fromApi(await api.get(projectId ? `/api/v1/projects/${projectId}/costs${query}` : `/api/v1/costs/summary${query}`));
    },
  );

  server.registerTool(
    "get_budget_status",
    {
      title: "Get budget status",
      description:
        "Whether a project is within budget this month: the state (ok, at_risk, over) of its own budget, its team, " +
        "department and company budgets, and its cost center budget. Call before deploying or scaling up. If a budget " +
        "is over, tell the user before adding cost.",
      inputSchema: { projectId: PROJECT },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) =>
      fromApi(await api.get(`/api/v1/projects/${projectId}/costs`), (body) => {
        const b = body as { month: string; currency: string; spent: number; forecast: number; budgets: unknown[]; overBudget: boolean; atRisk: boolean };
        return { month: b.month, currency: b.currency, spent: b.spent, forecast: b.forecast, overBudget: b.overBudget, atRisk: b.atRisk, budgets: b.budgets };
      }),
  );

  server.registerTool(
    "get_lifecycle",
    {
      title: "Get auto-teardown status",
      description:
        "Whether a project's environments are active, warned or hibernated by auto-teardown, why, and when its renewal " +
        "is due. Hibernated environments keep their data; deploy or wake_environment brings them back.",
      inputSchema: { projectId: PROJECT },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => fromApi(await api.get(`/api/v1/projects/${projectId}/lifecycle`)),
  );

  server.registerTool(
    "renew_project",
    {
      title: "Renew a project",
      description:
        "Confirms the project is still in use, which resets its renewal clock and wakes environments a lapsed renewal " +
        "hibernated. Only call this when the user says the project is still needed: a renewal is recorded in their name.",
      inputSchema: { projectId: PROJECT, note: z.string().max(500).optional().describe("Why it is still needed") },
    },
    async ({ projectId, note }) => fromApi(await api.post(`/api/v1/projects/${projectId}/renew`, note ? { note } : {})),
  );

  server.registerTool(
    "wake_environment",
    {
      title: "Wake a hibernated environment",
      description: "Restores the last deployed version of an environment that auto-teardown hibernated. Its data was kept.",
      inputSchema: { projectId: PROJECT, tier: TIER },
    },
    async ({ projectId, tier }) => fromApi(await api.post(`/api/v1/projects/${projectId}/environments/${tier}/wake`, {})),
  );

  server.registerTool(
    "get_connections",
    {
      title: "Get an environment's connection map",
      description:
        "Who the environment's workloads talk to over the last 24 hours, from Hubble flows: each peer (workload, cluster " +
        "component or external host with IP and DNS names), port, protocol, traffic type, flow and drop counts, and flags " +
        "such as dropped by policy or unencrypted to the internet. Use it to write egress rules in launchpad.yaml from real " +
        "traffic, or to explain a dropped connection. available is false when the cluster does not report flows.",
      inputSchema: { projectId: PROJECT, tier: TIER },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, tier }) => fromApi(await api.get(`/api/v1/projects/${projectId}/environments/${tier}/connections`)),
  );

  server.registerTool(
    "get_logs",
    {
      title: "Get pod logs and events",
      description:
        "Reads recent log lines and Kubernetes events for one environment, through the cluster agent, to troubleshoot a " +
        "deploy: why a pod crashes, cannot reach a dependency or is not ready. Each pod lists its containers with restarts, " +
        "the last termination reason (OOMKilled, Error) and waiting reason (CrashLoopBackOff, ImagePullBackOff). Leave out " +
        "service to see every pod in the namespace, dependencies such as redis included. previous reads what a crashed " +
        "container printed before it restarted. To follow logs, call again with sinceSeconds. Logs can hold secrets the app " +
        "printed: do not repeat values that look like credentials. Every read is audited.",
      inputSchema: {
        projectId: PROJECT,
        tier: TIER,
        service: z.string().min(1).max(63).optional().describe("A service from launchpad.yaml, or a dependency name such as redis"),
        pod: z.string().min(1).max(253).optional().describe("One pod by name"),
        tailLines: z.number().int().min(1).max(2000).optional().describe("Lines per container, default 200"),
        sinceSeconds: z.number().int().min(1).max(604800).optional().describe("Only lines newer than this"),
        previous: z.boolean().optional().describe("Logs of the previous container instance"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, tier, ...query }) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
      const qs = params.size ? `?${params}` : "";
      return fromApi(await api.get(`/api/v1/projects/${projectId}/environments/${encodeURIComponent(tier)}/logs${qs}`));
    },
  );

  const RUN = z.uuid().describe("Deployment run id, from deploy (runId) or list_deployments");
  server.registerTool(
    "list_deployments",
    {
      title: "List deployments",
      description:
        "Deployment runs, newest first: who asked, the environment and cluster, the state (running, waiting_approval, " +
        "rolling_out, succeeded, failed, aborted, superseded) and each step (validate, inputs, approval, images, render, " +
        "capacity, commit, sync, rollout) with times and messages. Leave out projectId for every project you can read; " +
        "active only lists runs still in progress.",
      inputSchema: {
        projectId: PROJECT.optional(),
        environment: z.string().min(1).max(20).optional().describe("Environment name, with projectId"),
        active: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (query) => {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
      return fromApi(await api.get(`/api/v1/deployments${params.size ? `?${params}` : ""}`));
    },
  );

  server.registerTool(
    "get_deployment",
    {
      title: "Get a deployment run",
      description:
        "One deployment run with its steps. After deploy, poll it until state is succeeded or failed: sync waits for Fleet " +
        "to apply the commit, rollout for every service to run its image and be ready. A rollout that fails names the " +
        "failing services; read get_logs for why.",
      inputSchema: { runId: RUN },
      annotations: { readOnlyHint: true },
    },
    async ({ runId }) => fromApi(await api.get(`/api/v1/deployments/${runId}`)),
  );

  server.registerTool(
    "abort_deployment",
    {
      title: "Abort a deployment",
      description:
        "Stops a run that waits for approval (the request is withdrawn) or is rolling out. A rollout is rolled back to the " +
        "environment's last successful run unless rollback is false. Confirm with the user first.",
      inputSchema: { runId: RUN, reason: z.string().max(500).optional(), rollback: z.boolean().optional() },
      annotations: { destructiveHint: true },
    },
    async ({ runId, ...body }) => fromApi(await api.post(`/api/v1/deployments/${runId}/abort`, body)),
  );

  server.registerTool(
    "rollback_deployment",
    {
      title: "Roll back to a deployment",
      description:
        "Deploys exactly what a successful run deployed: its launchpad.yaml and the images it pinned, which must still be " +
        "admitted to the environment. Confirm with the user first; prod may need a person's approval.",
      inputSchema: { runId: RUN.describe("A run that succeeded, to go back to") },
      annotations: { destructiveHint: true },
    },
    async ({ runId }) => fromApi(await api.post(`/api/v1/deployments/${runId}/rollback`, {})),
  );

  server.registerTool(
    "retry_deployment",
    {
      title: "Retry a deployment",
      description: "Runs a failed, aborted or superseded deploy again with the same launchpad.yaml and images.",
      inputSchema: { runId: RUN },
    },
    async ({ runId }) => fromApi(await api.post(`/api/v1/deployments/${runId}/retry`, {})),
  );

  server.registerTool(
    "control_rollout",
    {
      title: "Promote or abort a canary or blue-green release",
      description:
        "Moves a service with rollout in launchpad.yaml along, through the cluster agent and Argo Rollouts. promote " +
        "finishes the current pause and goes to the next canary step (or switches blue-green traffic to the new version); " +
        "promoteFull skips every remaining step; abort sends all traffic back to the stable version; retry starts an " +
        "aborted release again. Read get_environments first: rollout shows the step, weight and whether it is paused. " +
        "Promoting in a prod-level environment needs a person with promotion.approve, so agents get 403 there and should " +
        "ask a person. Abort when error rates or logs look worse than the stable version, and tell the user. Audited.",
      inputSchema: {
        projectId: PROJECT,
        tier: TIER,
        service: z.string().min(1).max(63).describe("The service from launchpad.yaml"),
        action: z.enum(["promote", "promoteFull", "abort", "retry"]),
      },
      annotations: { destructiveHint: true },
    },
    async ({ projectId, tier, service, action }) =>
      fromApi(
        await api.post(
          `/api/v1/projects/${projectId}/environments/${encodeURIComponent(tier)}/rollouts/${encodeURIComponent(service)}/${action}`,
          {},
        ),
      ),
  );

  server.registerTool(
    "list_company_context",
    {
      title: "List company context",
      description:
        "Lists the documents your organization wrote for agents to follow: design guidelines, security rules, engineering " +
        "standards, language and writing style, compliance notes. With projectId, every document that applies to that project " +
        "(the company's, its department's and team's, and the project's own), broadest first; without it, the company's. " +
        "Each has a priority: read every required one with get_context_document before writing or changing code, config or " +
        "user-facing text, and reference ones when the work touches their subject. Pass includeBodies to get them all at once.",
      inputSchema: {
        projectId: UUID.optional().describe("Project id from list_projects; leave out for the company's documents only"),
        includeBodies: z.boolean().default(false).describe("Return every document's full text, not only summaries"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId, includeBodies }) => {
      const query = includeBodies ? "?include=body" : "";
      return fromApi(await api.get(projectId ? `/api/v1/projects/${projectId}/context${query}` : `/api/v1/context${query}`));
    },
  );

  server.registerTool(
    "get_context_document",
    {
      title: "Get context document",
      description:
        "Returns one company context document in full (markdown), with its version. Pass the projectId you listed it for so " +
        "team documents that reach you through the project can be read. version returns an earlier version.",
      inputSchema: {
        id: UUID.describe("Document id from list_company_context"),
        projectId: UUID.optional().describe("The project you listed it for"),
        version: z.number().int().positive().optional().describe("An earlier version number; leave out for the latest"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id, projectId, version }) => {
      const params = new URLSearchParams();
      if (projectId) params.set("projectId", projectId);
      if (version) params.set("version", String(version));
      const query = params.size ? `?${params}` : "";
      const result = await api.get(`/api/v1/context-documents/${id}${query}`);
      if (result.status < 200 || result.status >= 300) return failure(describeApiError(result));
      const doc = result.body as { title: string; version: number; latestVersion: number; priority: string; category: string; scopeName: string; body: string };
      const header = `# ${doc.title}\n\nVersion ${doc.version}${doc.version !== doc.latestVersion ? ` (latest is ${doc.latestVersion})` : ""}, ${doc.priority}, ${doc.category}, from ${doc.scopeName}.\n\n---\n\n`;
      return { content: [{ type: "text", text: header + doc.body }] };
    },
  );

  server.registerResource(
    "company-context",
    new ResourceTemplate("launchpad://context/{id}", {
      list: async () => {
        const result = await api.get("/api/v1/context");
        if (result.status !== 200) return { resources: [] };
        const docs = (result.body as { documents: { id: string; title: string; summary: string }[] }).documents;
        return { resources: docs.map((d) => ({ uri: `launchpad://context/${d.id}`, name: d.title, description: d.summary, mimeType: "text/markdown" })) };
      },
    }),
    { title: "Company context document", mimeType: "text/markdown" },
    async (uri, { id }) => {
      const result = await api.get(`/api/v1/context-documents/${String(id)}`);
      if (result.status !== 200) throw new Error(describeApiError(result));
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: (result.body as { body: string }).body }] };
    },
  );

  server.registerTool(
    "list_secret_stores",
    {
      title: "List secret stores",
      description:
        "The org's secret managers (Vault, Akeyless, Infisical, Azure Key Vault, AWS, GCP and others) this project may use, " +
        "with the tiers each serves and the key prefix per tier, plus a launchpad.yaml example. Declare secrets by store and " +
        "key and read them with secretEnv; values are synced into the cluster and never pass through you or Launchpad. " +
        "registryCredentials lists the private registries this project can pull from: an image under one of them pulls with " +
        "its credential automatically, so nothing goes in launchpad.yaml. For a private registry not listed, ask an admin to add " +
        "a registry credential instead of making the package public.",
      inputSchema: { projectId: PROJECT },
      annotations: { readOnlyHint: true },
    },
    async ({ projectId }) => fromApi(await api.get(`/api/v1/projects/${projectId}/secret-stores`)),
  );

  server.registerTool(
    "get_cluster_headroom",
    {
      title: "Get cluster headroom",
      description:
        "How much room each cluster has: a band per cluster (plenty, limited, full) and the free CPU (millicores), memory " +
        "(bytes) and pods after the reserve. Callers with cluster read access also get pools and storage classes. Use it " +
        "to pick a cluster before placing an environment, and tell the user when nothing has room.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => fromApi(await api.get("/api/v1/clusters/headroom")),
  );

  server.registerTool(
    "check_placement",
    {
      title: "Check placement",
      description:
        "Would this environment fit, and where is it cheapest? Without cluster, ranks every cluster: those with every " +
        "required trait and room first, cheapest first, with monthlyCost at each cluster's prices, traits, missingTraits " +
        "and recommended (the cheapest cluster with room and the traits). With cluster, checks that one, lists " +
        "alternatives when it is refused, and names a cheaper cluster with room. Pass launchpad.yaml as spec to size it " +
        "from the rendered requests and apply its placement.requires; otherwise the tier's quota is used. Run it before " +
        "place_environment and deploy. A refusal can only be overridden by a person in the portal; never try to work " +
        "around it, tell the user and suggest the alternatives.",
      inputSchema: {
        projectId: PROJECT,
        tier: TIER,
        cluster: z.string().min(1).max(63).optional().describe("Cluster name; omit to rank all clusters"),
        spec: z.string().max(262_144).optional().describe("The full contents of launchpad.yaml"),
        requires: z.array(z.string().min(1).max(63)).max(10).optional().describe("Cluster traits the environment needs, such as region-eu or gpu"),
      },
      annotations: { readOnlyHint: true },
    },
    async (input) => fromApi(await api.post("/api/v1/placement/check", input)),
  );

  server.registerTool(
    "place_environment",
    {
      title: "Place an environment on a cluster",
      description:
        "Puts one environment of a project on a cluster, so it can deploy there. Call check_placement first and use its " +
        "recommended cluster unless the user chose another. Needs project.update on the project. When the cluster is too " +
        "full the answer is a refusal with alternatives: pick one of them, or tell the user, since only a person can " +
        "override capacity in the portal. Moving an environment that already runs does not move its data: tell the user " +
        "before moving one that has dependencies.",
      inputSchema: {
        projectId: PROJECT,
        tier: TIER,
        cluster: z.string().min(1).max(63).describe("Cluster name, from check_placement"),
      },
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ projectId, tier, cluster }) => {
      const res = await api.put(`/api/v1/projects/${projectId}/environments/${encodeURIComponent(tier)}/cluster`, { cluster });
      return fromApi(res, () => ({ placed: true, environment: tier, cluster }));
    },
  );

  server.registerTool(
    "list_alerts",
    {
      title: "List alerts",
      description:
        "Open capacity, agent, component and environment alerts the user can see, with severity, value, threshold and a " +
        "suggested action. Filter by cluster or state (firing, acknowledged, pending, resolved; comma separated).",
      inputSchema: {
        cluster: z.string().min(1).max(63).optional(),
        state: z.string().max(60).optional().describe("Default firing,acknowledged"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ cluster, state }) => {
      const q = new URLSearchParams({ ...(cluster ? { cluster } : {}), ...(state ? { state } : {}) }).toString();
      return fromApi(await api.get(`/api/v1/alerts${q ? `?${q}` : ""}`));
    },
  );

  server.registerTool(
    "get_cluster_health",
    {
      title: "Get cluster health",
      description:
        "One cluster's agent (version, last report, silent), Kubernetes version, platform components (Fleet agent, Cilium, " +
        "cert-manager, External Secrets, OpenCost, metrics-server, CloudNativePG) with ready state and version, capacity " +
        "by pool and storage class, and open alerts. Needs cluster read access.",
      inputSchema: { cluster: z.string().min(1).max(63) },
      annotations: { readOnlyHint: true },
    },
    async ({ cluster }) => fromApi(await api.get(`/api/v1/clusters/${encodeURIComponent(cluster)}/capacity`)),
  );

  return server;
}
