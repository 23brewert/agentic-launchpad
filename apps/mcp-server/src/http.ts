import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createApiClient, type FetchLike } from "./api-client.js";
import { createMcpServer } from "./server.js";
import type { Skill } from "./skills.js";

export interface HttpOptions {
  skills: Skill[];
  /** Base URL of the Launchpad REST API, for example http://localhost:8080. */
  apiUrl: string;
  /** Public, canonical URL of this MCP server, for example https://launchpad.example.com/mcp. */
  resourceUrl: string;
  /** The Launchpad OAuth issuer (the portal URL) that agents get tokens from. */
  issuer: string;
  fetch?: FetchLike;
}

const SCOPE = "launchpad";
const BEARER = /^Bearer lp_at_[\w-]{20,}$/;

/** RFC 9728: metadata lives at /.well-known/oauth-protected-resource plus the resource path. */
export function protectedResourceMetadataUrl(resourceUrl: string): string {
  const url = new URL(resourceUrl);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/$/, "");
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

/**
 * Zero trust at the edge: every MCP request must carry an OAuth access token
 * issued for this server, checked against the API before any tool runs. The
 * server keeps no session state; each request gets a fresh server bound to
 * that caller.
 */
export function createHttpHandler(options: HttpOptions) {
  const resource = options.resourceUrl.replace(/\/$/, "");
  const metadataUrl = protectedResourceMetadataUrl(resource);
  const metadataPath = new URL(metadataUrl).pathname;
  const mcpPath = new URL(resource).pathname || "/";
  const metadata = JSON.stringify({
    resource,
    authorization_servers: [options.issuer.replace(/\/$/, "")],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Launchpad MCP server",
  });

  function unauthorized(res: ServerResponse, message: string, invalidToken: boolean) {
    const params = [
      `resource_metadata="${metadataUrl}"`,
      `scope="${SCOPE}"`,
      ...(invalidToken ? ['error="invalid_token"'] : []),
    ];
    res
      .writeHead(401, { "content-type": "application/json", "www-authenticate": `Bearer ${params.join(", ")}` })
      .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }));
  }

  return async (req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? "").split("?")[0];
    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
      return;
    }
    if (path === metadataPath || path === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }).end(metadata);
      return;
    }
    if (path !== mcpPath && path !== "/mcp") {
      res.writeHead(404).end();
      return;
    }

    const authorization = req.headers.authorization ?? "";
    if (!authorization) {
      unauthorized(res, "Sign in to Launchpad: your MCP client opens a browser for you to approve access.", false);
      return;
    }
    if (!BEARER.test(authorization)) {
      unauthorized(res, "This server only accepts access tokens issued by Launchpad for it.", true);
      return;
    }
    const api = createApiClient(options.apiUrl, authorization, options.fetch);
    let me;
    try {
      me = await api.get("/api/v1/me");
    } catch {
      res.writeHead(502, { "content-type": "application/json" }).end(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32002, message: "The Launchpad API is unreachable." }, id: null }),
      );
      return;
    }
    // Only 401 means the token is bad. A rate limit or an API hiccup is temporary:
    // say so, so clients wait and retry instead of signing in again.
    if (me.status === 429) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "30" }).end(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32003, message: "Launchpad is rate limiting this user. Wait 30 seconds and try again; the token is still valid." }, id: null }),
      );
      return;
    }
    if (me.status >= 500) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "10" }).end(
        JSON.stringify({ jsonrpc: "2.0", error: { code: -32002, message: `The Launchpad API answered ${me.status}. Try again shortly; the token is still valid.` }, id: null }),
      );
      return;
    }
    if (me.status !== 200) {
      unauthorized(res, "The access token is invalid, expired or revoked. Sign in again.", true);
      return;
    }

    const server = createMcpServer(options.skills, api);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };
}
