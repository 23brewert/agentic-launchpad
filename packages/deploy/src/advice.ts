import type { LaunchpadSpec } from "./spec.js";

/** Something in a valid launchpad.yaml that probably does not do what the author meant. */
export interface SpecWarning {
  rule: string;
  path: string;
  message: string;
  fix: string;
}

const LOCALHOST = /\b(localhost|127\.0\.0\.1|0\.0\.0\.0)\b/;
const HTTP_HOST = /\bhttps?:\/\/([a-z][-a-z0-9]*)(?::(\d+))?(?=[/\s"'?]|$)/g;

/**
 * Advice for apps with more than one service: how they reach each other and
 * what is exposed. None of it blocks a deploy; validate_config and
 * check_compliance return it so an agent can fix it before shipping.
 */
export function specWarnings(spec: LaunchpadSpec): SpecWarning[] {
  const out: SpecWarning[] = [];
  const services = new Map(spec.services.map((s) => [s.name, s]));
  const deps = new Set(spec.dependencies.map((d) => d.name));

  if (!spec.services.some((s) => s.ingress)) {
    out.push({
      rule: "config.exposed",
      path: "services",
      message: "No service has an ingress, so nothing is reachable from outside the cluster.",
      fix: "Add ingress: { path: / } to the service people open in a browser. Leave it out only for internal-only apps.",
    });
  }

  // A non-root path only makes sense on a host that something else serves at
  // "/". host defaults to the service name, so an API on /api without a shared
  // host gets its own hostname and a same-origin front end never reaches it.
  const rootHosts = new Set(spec.services.filter((s) => s.ingress?.path === "/").map((s) => s.ingress!.host ?? s.name));
  spec.services.forEach((svc, i) => {
    if (!svc.ingress || svc.ingress.path === "/") return;
    const host = svc.ingress.host ?? svc.name;
    if (rootHosts.has(host)) return;
    const front = spec.services.find((s) => s.ingress?.path === "/");
    out.push({
      rule: "config.ingress_host",
      path: `services[${i}].ingress`,
      message: `"${svc.name}" is served on host "${host}" at ${svc.ingress.path}, and no service serves / on that host${
        svc.ingress.host === undefined ? ` (host defaults to the service name)` : ""
      }.${front ? ` "${front.name}" is on host "${front.ingress!.host ?? front.name}", so relative calls to ${svc.ingress.path} from it will not reach "${svc.name}".` : ""}`,
      fix: front
        ? `To share one origin, set the same host on both, such as host: ${front.ingress!.host ?? front.name} on "${svc.name}". To keep separate hostnames, pass the front end LAUNCHPAD_${svc.name.toUpperCase().replace(/-/g, "_")}_PUBLIC_URL and allow its origin with CORS.`
        : `Set path: / unless the app really answers only under ${svc.ingress.path}, or put a service on / with the same host.`,
    });
  });

  spec.services.forEach((svc, i) => {
    const lastSlash = svc.image.lastIndexOf("/");
    const tagged = svc.image.indexOf(":", lastSlash) > -1 && !svc.image.includes("@");
    if (tagged) {
      out.push({
        rule: "config.image_repository",
        path: `services[${i}].image`,
        message: `${svc.image} names a tag, which deploys ignore: each environment runs the version tag and digest that passed its gate.`,
        fix: `Write the repository only (${svc.image.slice(0, svc.image.indexOf(":", lastSlash))}); pick the version with register_image and promote.`,
      });
    }
    for (const [name, value] of Object.entries(svc.env)) {
      const path = `services[${i}].env.${name}`;
      if (LOCALHOST.test(value)) {
        out.push({
          rule: "config.service_url",
          path,
          message: `${name} points at localhost, but each service runs in its own pod.`,
          fix: "Call another service at http://<name> (port 80), or read LAUNCHPAD_<NAME>_URL, which the platform sets.",
        });
      }
      for (const match of value.matchAll(HTTP_HOST)) {
        const [, host, port] = match;
        const target = services.get(host!);
        if (target && port && Number(port) !== 80) {
          out.push({
            rule: "config.service_url",
            path,
            message: `${name} calls ${host} on port ${port}, but services are reached on port 80 inside the cluster.`,
            fix: `Use http://${host} (the Service maps port 80 to ${target.port ?? "the container port"}), or read LAUNCHPAD_${host!.toUpperCase().replace(/-/g, "_")}_URL.`,
          });
        } else if (target && target.port === undefined) {
          out.push({
            rule: "config.service_url",
            path,
            message: `${name} calls ${host}, which has no port and so cannot be reached.`,
            fix: `Give ${host} a port if it serves requests.`,
          });
        } else if (!target && !deps.has(host!) && host !== "localhost") {
          out.push({
            rule: "config.service_url",
            path,
            message: `${name} calls http://${host}, but there is no service named ${host}.`,
            fix: `Use one of: ${[...services.keys()].filter((n) => services.get(n)!.port !== undefined).join(", ") || "(no service has a port)"}. Catalog dependencies inject their own connection variables.`,
          });
        }
      }
    }
  });
  return out;
}

/** Where each exposed service will answer, with the host default filled in. */
export interface ResolvedRoute {
  service: string;
  host: string;
  path: string;
  /** URL pattern; the project, tier and cluster base domain are filled in at deploy. */
  url: string;
  prodUrl: string;
}

export function resolvedRoutes(spec: LaunchpadSpec): ResolvedRoute[] {
  return spec.services
    .filter((s) => s.ingress)
    .map((s) => {
      const host = s.ingress!.host ?? s.name;
      const path = s.ingress!.path;
      return {
        service: s.name,
        host,
        path,
        url: `https://${host}-<project>-<tier>.<base domain>${path}`,
        prodUrl: `https://${host}-<project>.<base domain>${path}`,
      };
    });
}

/** The spec as validate_config returns it: every ingress shows the host it gets. */
export function withResolvedHosts(spec: LaunchpadSpec): LaunchpadSpec {
  return {
    ...spec,
    services: spec.services.map((s) => (s.ingress ? { ...s, ingress: { ...s.ingress, host: s.ingress.host ?? s.name } } : s)),
  };
}
