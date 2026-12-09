import type { FastifyInstance } from "fastify";
import { WindowLimiter } from "./limiter.js";

export interface HardeningOptions {
  appUrl: string;
  /** Send Strict-Transport-Security (when the app is served over https). */
  hsts: boolean;
  /** Requests per minute per signed-in user, or per address before sign-in. 0 turns it off. */
  ratePerMinute: number;
}

const UNSAFE = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Response headers, a cross-site request check for cookie sessions, and a
 * per-user request limit for the whole API. The web container sets its own
 * headers for the portal's pages; these cover the API and auth endpoints.
 */
export function registerHardening(app: FastifyInstance, options: HardeningOptions): void {
  const appOrigin = new URL(options.appUrl).origin;
  const limiter = new WindowLimiter(60_000);

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "no-referrer");
    reply.header("cross-origin-opener-policy", "same-origin");
    reply.header("cross-origin-resource-policy", "same-origin");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=()");
    if (!reply.hasHeader("content-security-policy")) reply.header("content-security-policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (options.hsts) reply.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    const path = request.url.split("?")[0] ?? "";
    if ((path.startsWith("/api/") || path.startsWith("/auth/")) && !reply.hasHeader("cache-control")) reply.header("cache-control", "no-store");
    return payload;
  });

  // Cookie sessions only: browsers mark cross-site requests, and a request
  // from another site never gets to change anything. Bearer tokens are not
  // sent automatically by browsers, so they need no such check.
  app.addHook("preHandler", async (request, reply) => {
    if (!UNSAFE.has(request.method) || request.headers.authorization || !request.cookies?.lp_session) return;
    const site = request.headers["sec-fetch-site"];
    const origin = request.headers.origin;
    if (site === "cross-site" || site === "same-site" || (origin && origin !== appOrigin)) {
      return reply.code(403).send({ error: "cross_site_request", message: "requests from other sites are refused" });
    }
    return undefined;
  });

  if (options.ratePerMinute > 0) {
    app.addHook("preHandler", async (request, reply) => {
      const path = request.url.split("?")[0] ?? "";
      if (!path.startsWith("/api/")) return undefined;
      const key = request.principal ? `user:${request.principal.userId}` : `ip:${request.ip}`;
      const wait = limiter.hit(key, options.ratePerMinute);
      if (wait > 0) {
        return reply.code(429).header("retry-after", String(wait)).send({ error: "rate_limited", message: `too many requests; try again in ${wait} seconds` });
      }
      return undefined;
    });
  }
}
