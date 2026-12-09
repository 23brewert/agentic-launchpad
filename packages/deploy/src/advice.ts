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
