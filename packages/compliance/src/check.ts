import { type BaseImageRule, ENVIRONMENT_TIERS, type EnvironmentTier, matchBaseImage, parseImageRef } from "@launchpad/core";
import { type LaunchpadSpec, parseSpec, specWarnings } from "@launchpad/deploy";
import { checkRenovateConfig } from "./renovate.js";
import { exposedPorts, finalUser, keyValues, parseDockerfile, type Stage } from "./dockerfile.js";

export type Severity = "error" | "warning";

export interface PolicyRule {
  id: string;
  severity: Severity;
  title: string;
  /** Why the platform needs it, in a sentence an agent can repeat to a developer. */
  why: string;
}

/**
 * The platform's build and run rules. Errors block deployment or promotion;
 * warnings are strong recommendations. Every rule applies to any language.
 */
export const POLICY_RULES: PolicyRule[] = [
  { id: "container.present", severity: "error", title: "The app has a Dockerfile or Containerfile", why: "Launchpad runs every app as a container image, whatever the language." },
  { id: "config.present", severity: "error", title: "The repository has a launchpad.yaml", why: "It tells the platform which containers to run and which catalog services they need." },
  { id: "config.valid", severity: "error", title: "launchpad.yaml matches the schema", why: "The platform renders Kubernetes objects from it and rejects invalid files." },
  { id: "image.tag_pinned", severity: "error", title: "Base images use an explicit version, never latest", why: "Builds must be reproducible and reviewable." },
  { id: "image.digest_pinned", severity: "warning", title: "Base images are pinned by digest", why: "A digest cannot change under you; Renovate keeps digests up to date." },
  { id: "image.allowlisted", severity: "error", title: "The final base image is on the org's allowed list", why: "The security gate refuses images built on bases the org has not approved." },
  { id: "image.base_label", severity: "warning", title: "The image records its base image", why: "The gate reads org.opencontainers.image.base.name to check the allowlist." },
  { id: "runtime.non_root", severity: "error", title: "The final stage runs as a numeric non-root USER", why: "Pods run with runAsNonRoot, which needs a numeric UID other than 0." },
  { id: "runtime.writable_tmp_only", severity: "warning", title: "The app writes only to /tmp at runtime", why: "The root filesystem is read only; /tmp is a small writable volume. Use catalog buckets or databases for data." },
  { id: "secrets.not_in_image", severity: "error", title: "No secrets in the image or in launchpad.yaml", why: "Secrets come from the platform at runtime; anything in an image or Git is exposed." },
  { id: "build.dockerignore", severity: "warning", title: "A .dockerignore keeps .git and .env files out of the build", why: "It keeps secrets and history out of images and speeds up builds." },
  { id: "build.no_remote_add", severity: "warning", title: "No ADD from URLs", why: "Remote downloads are not verified; fetch with checksums in a build stage instead." },
  { id: "config.port_matches", severity: "warning", title: "Service ports match what the image EXPOSEs", why: "A mismatch usually means the health check and traffic go to the wrong port." },
  { id: "config.health_check", severity: "warning", title: "Each service answers its health check", why: "Readiness and liveness probes default to GET /healthz on the service port." },
  { id: "deps.renovate_present", severity: "error", title: "The repository has a Renovate config (checked when a project is given)", why: "Renovate opens the upgrade and security fix PRs the org's upgrade policy describes." },
  { id: "deps.renovate_policy", severity: "error", title: "The Renovate config matches the project's upgrade policy", why: "Release-age holds and auto-merge limits only protect the app if the repository's config carries them; get_renovate_config renders it." },
  { id: "config.exposed", severity: "warning", title: "Some service has an ingress", why: "Without one, nothing in the app is reachable from outside the cluster." },
  { id: "config.image_repository", severity: "warning", title: "launchpad.yaml names image repositories, not tags", why: "Each environment runs the version that passed its gate; a tag in launchpad.yaml is ignored and misleads readers." },
  { id: "config.ingress_host", severity: "warning", title: "A service on a sub-path shares a host with a service on /", why: "host defaults to the service name, so an API on /api without a shared host gets its own hostname and a same-origin front end cannot reach it." },
  { id: "config.service_url", severity: "warning", title: "Services call each other at http://<name>", why: "Each service runs in its own pod behind a Service on port 80; localhost, container ports and unknown names fail at runtime." },
  { id: "config.prod_replicas", severity: "warning", title: "Production runs at least 2 replicas", why: "One replica means downtime on every deploy and node drain." },
];

export interface Finding {
  rule: string;
  severity: Severity;
  file?: string;
  line?: number;
  message: string;
  /** What to change, specific enough for an agent to apply. */
  fix: string;
}

export interface ComplianceInput {
  /** Repository-relative path to file text. Send Dockerfiles, launchpad.yaml and .dockerignore. */
  files: Record<string, string>;
  baseImageRules: BaseImageRule[];
  now?: Date;
  /**
   * The Renovate config rendered from the project's upgrade policy. When set,
   * the repository's renovate.json must be among the files and match it.
   */
  renovateConfig?: Record<string, unknown>;
}

export interface ComplianceReport {
  compliant: boolean;
  errors: number;
  warnings: number;
  findings: Finding[];
  /** Tiers the final base image of each Dockerfile is allowed in. */
  baseImages: Array<{ file: string; ref: string; allowedTiers: EnvironmentTier[] }>;
}

const SECRET_NAME = /(PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|CREDENTIALS?)/i;
const BASENAME = (path: string) => path.split("/").at(-1) ?? path;
const isDockerfile = (path: string) => /^(Dockerfile|Containerfile)(\..+)?$|\.(dockerfile|containerfile)$/i.test(BASENAME(path));
const isSpec = (path: string) => /^launchpad\.ya?ml$/.test(BASENAME(path));

function finalStage(stages: Stage[]): Stage | undefined {
  return stages.at(-1);
}

/** Follows `FROM <stage>` back to the external image a stage is built on. */
function externalBase(stage: Stage, stages: Stage[]): Stage {
  let current = stage;
  for (let hops = 0; hops < stages.length; hops++) {
    const parent = stages.find((s) => s.name && s.name === current.from);
    if (!parent) return current;
    current = parent;
  }
  return current;
}

function checkDockerfile(file: string, text: string, rules: BaseImageRule[], now: Date, report: ComplianceReport) {
  const add = (f: Omit<Finding, "file">) => report.findings.push({ file, ...f });
  const { stages } = parseDockerfile(text);
  if (stages.length === 0) {
    add({ rule: "container.present", severity: "error", message: "No FROM instruction found.", fix: "Write a multi-stage Dockerfile starting FROM an allowed base image." });
    return { ports: [] as number[] };
  }

  const stageNames = new Set(stages.flatMap((s) => (s.name ? [s.name] : [])));
  for (const stage of stages) {
    if (stageNames.has(stage.from) || stage.from === "scratch") continue;
    if (stage.from.includes("$")) {
      add({ rule: "image.tag_pinned", severity: "warning", line: stage.line, message: `FROM ${stage.from} uses a build argument without a default, so the policy cannot check it.`, fix: "Give the ARG a default value before the first FROM." });
      continue;
    }
    let ref;
    try {
      ref = parseImageRef(stage.from);
    } catch {
      add({ rule: "image.tag_pinned", severity: "error", line: stage.line, message: `FROM ${stage.from} is not a valid image reference.`, fix: "Use registry/repository:tag@sha256:digest." });
      continue;
    }
    if (!ref.digest && (!ref.tag || ref.tag === "latest")) {
      add({ rule: "image.tag_pinned", severity: "error", line: stage.line, message: `FROM ${stage.from} has no version or uses latest.`, fix: "Use an explicit version tag, for example :26-slim, and pin its digest." });
    } else if (!ref.digest) {
      add({ rule: "image.digest_pinned", severity: "warning", line: stage.line, message: `FROM ${stage.from} is not pinned by digest.`, fix: `Append @sha256:<digest> (run: docker buildx imagetools inspect ${stage.from}).` });
    }
    for (const ins of stage.instructions) {
      if (ins.keyword === "ADD" && /\bhttps?:\/\//.test(ins.args)) {
        add({ rule: "build.no_remote_add", severity: "warning", line: ins.line, message: "ADD downloads from a URL without verifying it.", fix: "Download in a build stage with curl and check a SHA-256 checksum, then COPY --from that stage." });
      }
    }
  }

  // Secrets baked into any stage end up in layers or history.
  for (const stage of stages) {
    for (const ins of stage.instructions) {
      if (ins.keyword === "ENV" || ins.keyword === "ARG") {
        for (const { key, value } of keyValues(ins)) {
          if (!SECRET_NAME.test(key)) continue;
          if (ins.keyword === "ENV" && value) {
            add({ rule: "secrets.not_in_image", severity: "error", line: ins.line, message: `ENV ${key} puts a secret into the image.`, fix: `Remove it. The platform injects secrets as environment variables at runtime; read ${key} from the environment.` });
          } else if (ins.keyword === "ARG") {
            add({ rule: "secrets.not_in_image", severity: "warning", line: ins.line, message: `ARG ${key} looks like a secret; build arguments are saved in the image history.`, fix: "Use a BuildKit secret mount: RUN --mount=type=secret,id=... instead." });
          }
        }
      }
      if ((ins.keyword === "COPY" || ins.keyword === "ADD") && /(^|\s|\/)\.env(\.[\w-]+)?(\s|$)/.test(ins.args)) {
        add({ rule: "secrets.not_in_image", severity: "error", line: ins.line, message: "A .env file is copied into the image.", fix: "Do not copy .env files; add them to .dockerignore and let the platform provide settings." });
      }
    }
  }

  const last = finalStage(stages)!;
  const user = finalUser(last);
  if (!user) {
    add({ rule: "runtime.non_root", severity: "error", line: last.line, message: "The final stage has no USER, so it runs as root.", fix: "Add USER 10001 (or the base image's non-root UID, such as 65532 for distroless) at the end of the final stage." });
  } else if (!/^\d+$/.test(user.user)) {
    add({ rule: "runtime.non_root", severity: "error", line: user.line, message: `USER ${user.user} is a name; Kubernetes can only prove a numeric UID is non-root.`, fix: "Use the numeric UID, for example USER 10001 or USER 65532 for distroless." });
  } else if (user.user === "0") {
    add({ rule: "runtime.non_root", severity: "error", line: user.line, message: "USER 0 is root.", fix: "Run as a numeric non-root UID such as 10001." });
  }

  const base = externalBase(last, stages);
  if (base.from !== "scratch" && !base.from.includes("$")) {
    const allowedTiers = ENVIRONMENT_TIERS.filter((tier) => matchBaseImage({ ref: base.from }, rules, tier, now).allowed);
    report.baseImages.push({ file, ref: base.from, allowedTiers });
    if (rules.length === 0) {
      add({ rule: "image.allowlisted", severity: "error", line: base.line, message: "The org has no allowed base images yet, so the security gate will refuse every image.", fix: "Ask an org admin to add base images under Admin, Allowed images, then use one of them." });
    } else if (allowedTiers.length === 0) {
      const reason = matchBaseImage({ ref: base.from }, rules, "dev", now).reason;
      add({ rule: "image.allowlisted", severity: "error", line: base.line, message: `${base.from} is not an allowed base image (${reason}).`, fix: "Switch the final stage to an allowed base image; call get_policy for the list." });
    } else if (allowedTiers.length < ENVIRONMENT_TIERS.length) {
      add({ rule: "image.allowlisted", severity: "warning", line: base.line, message: `${base.from} is allowed only in ${allowedTiers.join(", ")}.`, fix: "Use a base image allowed in every tier, or it cannot be promoted to production." });
    }
  }
  if (!last.instructions.some((i) => i.keyword === "LABEL" && i.args.includes("org.opencontainers.image.base.name"))) {
    add({ rule: "image.base_label", severity: "warning", line: last.line, message: "The image does not record its base image.", fix: `Add LABEL org.opencontainers.image.base.name="${base.from}" to the final stage, or build with docker buildx so it is set for you.` });
  }
  return { ports: exposedPorts(last) };
}

const normalize = (path: string) =>
  path
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part && part !== ".")
    .join("/");
const dirname = (path: string) => normalize(path).split("/").slice(0, -1).join("/");

/**
 * The Dockerfile that builds a service: services[].build when set, else one
 * in a directory named after the service, else the only Dockerfile sent.
 */
export function dockerfileForService(
  svc: { name: string; build?: { context: string; dockerfile?: string | undefined } | undefined },
  dockerfiles: string[],
  specDir = "",
): { file?: string; declared?: string } {
  const files = dockerfiles.map(normalize);
  if (svc.build) {
    const context = normalize([specDir, svc.build.context].filter(Boolean).join("/"));
    const declared = normalize(svc.build.dockerfile ? [specDir, svc.build.dockerfile].filter(Boolean).join("/") : [context, "Dockerfile"].filter(Boolean).join("/"));
    const file = dockerfiles[files.indexOf(declared)];
    return { declared, ...(file ? { file } : {}) };
  }
  const named = dockerfiles.filter((f) => dirname(f).split("/").at(-1) === svc.name);
  if (named.length === 1) return { file: named[0]! };
  if (dockerfiles.length === 1) return { file: dockerfiles[0]! };
  return {};
}

function checkSpec(file: string, spec: LaunchpadSpec, portsByFile: Map<string, number[]>, report: ComplianceReport) {
  const add = (f: Omit<Finding, "file">) => report.findings.push({ file, ...f });
  for (const w of specWarnings(spec)) add({ rule: w.rule, severity: "warning", message: `${w.path}: ${w.message}`, fix: w.fix });
  const dockerfiles = [...portsByFile.keys()];
  spec.services.forEach((svc, i) => {
    const pair = dockerfileForService(svc, dockerfiles, dirname(file));
    if (svc.build && !pair.file && dockerfiles.length > 0) {
      add({ rule: "config.port_matches", severity: "warning", message: `services[${i}].build points at ${pair.declared}, which was not sent, so its port could not be checked.`, fix: `Send ${pair.declared} with the other files, or correct services[${i}].build.` });
    }
    if (!pair.file && !svc.build && dockerfiles.length > 1 && svc.port !== undefined) {
      add({ rule: "config.port_matches", severity: "warning", message: `services[${i}] "${svc.name}": cannot tell which of ${dockerfiles.join(", ")} builds it, so its port was not checked.`, fix: `Set services[${i}].build: { context: <dir>, dockerfile: <dir>/Dockerfile }, or put its Dockerfile in a directory named ${svc.name}.` });
    }
    const ports = pair.file ? (portsByFile.get(pair.file) ?? []) : [];
    if (svc.port !== undefined && ports.length > 0 && !ports.includes(svc.port)) {
      add({ rule: "config.port_matches", severity: "warning", message: `services[${i}] "${svc.name}" listens on ${svc.port}, but ${pair.file} EXPOSEs ${ports.join(", ")}.`, fix: "Make the service port and EXPOSE agree with the port the app actually listens on." });
    }
    if (!svc.healthCheck && svc.port !== undefined) {
      add({ rule: "config.health_check", severity: "warning", message: `services[${i}] "${svc.name}" uses the default health check, GET /healthz on port ${svc.port}. This is not verified statically; the readiness probe checks it at deploy.`, fix: "Make the app answer GET /healthz with 200 when ready, or set healthCheck.path to an existing endpoint. Probes call the pod directly, so use the app's own path, not the ingress prefix." });
    }
    for (const [key, value] of Object.entries(svc.env)) {
      if (SECRET_NAME.test(key) && value) {
        add({ rule: "secrets.not_in_image", severity: "error", message: `services[${i}].env.${key} is a secret in a file that lives in Git.`, fix: `Remove it. Use a catalog dependency (its credentials are injected), or declare it under secrets from a store in list_secret_stores and read it with secretEnv. Rotate the value if it was ever committed.` });
      }
    }
    const prod = typeof svc.replicas === "number" ? svc.replicas : svc.replicas?.prod;
    if (prod !== undefined && prod < 2) {
      add({ rule: "config.prod_replicas", severity: "warning", message: `services[${i}] "${svc.name}" runs ${prod} replica in prod.`, fix: "Set replicas.prod to 2 or more, and make sure the app keeps no state in memory between requests." });
    }
  });
}

/**
 * Each Dockerfile's build context needs a .dockerignore that keeps .git and
 * .env out. The ignore file is <Dockerfile>.dockerignore (BuildKit), or
 * .dockerignore in the Dockerfile's directory, or the root one when the
 * Dockerfile's directory has none. Each file is reported once.
 */
function checkDockerignores(files: Record<string, string>, dockerfiles: string[], report: ComplianceReport) {
  const paths = new Map(Object.keys(files).map((p) => [normalize(p), p]));
  const seen = new Set<string>();
  for (const dockerfile of dockerfiles) {
    const dir = dirname(dockerfile);
    const candidates = [`${normalize(dockerfile)}.dockerignore`, normalize([dir, ".dockerignore"].filter(Boolean).join("/")), ".dockerignore"];
    const found = candidates.map((c) => paths.get(c)).find(Boolean);
    const key = found ?? `missing:${dir}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const text = found ? files[found]! : undefined;
    const missing = [".git", ".env"].filter((entry) => !text?.split("\n").some((l) => l.trim().replace(/^\/|\*+$/g, "").startsWith(entry)));
    if (!missing.length) continue;
    report.findings.push({
      rule: "build.dockerignore",
      severity: "warning",
      file: found ?? normalize([dir, ".dockerignore"].filter(Boolean).join("/")),
      message: found ? `${found} does not exclude ${missing.join(" and ")}.` : `No .dockerignore was sent for the build context of ${dockerfile}.`,
      fix: "Add a .dockerignore with at least .git, .env and .env.* (and build output such as node_modules, target or bin).",
    });
  }
}

/**
 * Checks an app's container build and launchpad.yaml against platform policy
 * and the org's allowed base images. Works for any language: it reads the
 * Dockerfile and config, never the source code.
 */
export function checkCompliance(input: ComplianceInput): ComplianceReport {
  const now = input.now ?? new Date();
  const report: ComplianceReport = { compliant: true, errors: 0, warnings: 0, findings: [], baseImages: [] };
  const paths = Object.keys(input.files);
  const dockerfiles = paths.filter(isDockerfile);
  const specs = paths.filter(isSpec);

  if (dockerfiles.length === 0) {
    report.findings.push({ rule: "container.present", severity: "error", message: "No Dockerfile or Containerfile was provided.", fix: "Containerize the app (see the containerize-app skill), then check again with the file included." });
  }
  const portsByFile = new Map(dockerfiles.map((file) => [file, checkDockerfile(file, input.files[file]!, input.baseImageRules, now, report).ports]));
  checkDockerignores(input.files, dockerfiles, report);

  if (specs.length === 0) {
    report.findings.push({ rule: "config.present", severity: "error", message: "No launchpad.yaml was provided.", fix: "Write launchpad.yaml at the repository root (see get_service_catalog and the launchpad-workflow skill), then check again." });
  }
  for (const file of specs) {
    const parsed = parseSpec(input.files[file]!);
    if (!parsed.ok) {
      for (const issue of parsed.issues) {
        report.findings.push({ rule: "config.valid", severity: "error", file, message: `${issue.path}: ${issue.message}`, fix: issue.fix ?? "Correct this field; get_config_reference lists every field, and validate_config shows the remaining issues." });
      }
      continue;
    }
    checkSpec(file, parsed.spec, portsByFile, report);
  }

  if (input.renovateConfig) report.findings.push(...checkRenovateConfig(input.files, input.renovateConfig));

  report.errors = report.findings.filter((f) => f.severity === "error").length;
  report.warnings = report.findings.length - report.errors;
  report.compliant = report.errors === 0;
  return report;
}
