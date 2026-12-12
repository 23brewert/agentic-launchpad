import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { FetchLike } from "./api-client.js";
import { createHttpHandler } from "./http.js";

const TOKEN = "lp_at_abcdefghijklmnopqrstuvwxyz0123456789";
let server: Server | undefined;

afterEach(() => server?.close());

async function start(fetchImpl: FetchLike) {
  server = createServer(
    createHttpHandler({
      skills: [],
      apiUrl: "http://api.example.internal",
      resourceUrl: "https://launchpad.example.com/mcp",
      issuer: "https://launchpad.example.com",
      fetch: fetchImpl,
    }),
  );
  await new Promise<void>((resolve) => server!.listen(0, resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
};

function post(base: string, headers: Record<string, string> = {}) {
  return fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(initialize),
  });
}

describe("MCP HTTP edge", () => {
  it("challenges with where to find the authorization server", async () => {
    const base = await start(async () => new Response("{}", { status: 200 }));
    const res = await post(base);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://launchpad.example.com/.well-known/oauth-protected-resource/mcp", scope="launchpad"',
    );
  });

  it("publishes protected resource metadata", async () => {
    const base = await start(async () => new Response("{}", { status: 200 }));
    const res = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(await res.json()).toEqual({
      resource: "https://launchpad.example.com/mcp",
      authorization_servers: ["https://launchpad.example.com"],
      scopes_supported: ["launchpad"],
      bearer_methods_supported: ["header"],
      resource_name: "Launchpad MCP server",
    });
  });

  it("refuses tokens that Launchpad did not issue, without calling the API", async () => {
    let called = false;
    const base = await start(async () => {
      called = true;
      return new Response("{}", { status: 200 });
    });
    const res = await post(base, { authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.other.idp" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(called).toBe(false);
  });

  it("rejects a token the API does not accept", async () => {
    const base = await start(async () => new Response('{"error":"invalid_token"}', { status: 401 }));
    expect((await post(base, { authorization: `Bearer ${TOKEN}` })).status).toBe(401);
  });

  it("reports a rate limit or API failure as temporary, not as a bad token", async () => {
    const limited = await start(async () => new Response('{"error":"rate_limited"}', { status: 429 }));
    const res = await post(limited, { authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(((await res.json()) as { error: { message: string } }).error.message).toContain("still valid");
    server?.close();
    const failing = await start(async () => new Response("oops", { status: 502 }));
    const down = await post(failing, { authorization: `Bearer ${TOKEN}` });
    expect(down.status).toBe(503);
    expect(down.headers.get("www-authenticate")).toBeNull();
  });

  it("serves MCP once the API accepts the token, forwarding it unchanged", async () => {
    const seen: string[] = [];
    const base = await start(async (url, init) => {
      seen.push(`${url} ${(init.headers as Record<string, string>).authorization}`);
      return new Response('{"email":"dev@example.com"}', { status: 200 });
    });
    const res = await post(base, { authorization: `Bearer ${TOKEN}` });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("agentic-launchpad");
    expect(seen).toEqual([`http://api.example.internal/api/v1/me Bearer ${TOKEN}`]);
  });
});
