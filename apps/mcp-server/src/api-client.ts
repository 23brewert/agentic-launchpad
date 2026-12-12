/**
 * Calls the Launchpad REST API with the agent's own credentials. The MCP server
 * holds no privileges of its own: every tool call is authorized by the API
 * against the roles of the developer who owns the token.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** The MCP tool being run, sent to the API so its audit log names the tool. */
export const toolContext = new AsyncLocalStorage<string>();

export interface ApiClient {
  get(path: string): Promise<ApiResult>;
  post(path: string, body: unknown): Promise<ApiResult>;
  put(path: string, body: unknown): Promise<ApiResult>;
}

export interface ApiResult {
  status: number;
  body: unknown;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export function createApiClient(baseUrl: string, authorization: string, fetchImpl: FetchLike = fetch): ApiClient {
  async function call(method: string, path: string, body?: unknown): Promise<ApiResult> {
    const response = await fetchImpl(new URL(path, baseUrl).href, {
      method,
      headers: {
        authorization,
        accept: "application/json",
        ...(toolContext.getStore() ? { "x-launchpad-mcp-tool": toolContext.getStore()! } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // Keep the raw text; error messages below still make sense of it.
    }
    return { status: response.status, body: parsed };
  }
  return {
    get: (path) => call("GET", path),
    post: (path, body) => call("POST", path, body),
    put: (path, body) => call("PUT", path, body),
  };
}

/** Turns an API error into a sentence an agent can act on. */
export function describeApiError(result: ApiResult): string {
  const body = (result.body ?? {}) as { error?: string; message?: string; action?: string; issues?: unknown };
  switch (result.status) {
    case 401:
      return "Launchpad rejected the access token. Reconnect the Launchpad MCP server in your client to sign in again.";
    case 403:
      // Guardrails explain themselves: agents paused, or an action only a person may take.
      if (body.error === "agents_paused" || body.error === "human_only") return body.message ?? "A person must do this in the portal.";
      return `Not allowed: the token owner's roles do not grant ${body.action ?? "this action"} here. Ask an org unit admin for a role binding.`;
    case 404:
      return body.message ?? "Not found.";
    case 429:
      return body.message ?? "Too many requests from this agent. Wait a minute and try again, and avoid retry loops.";
    case 400:
    case 409:
    case 422:
    case 502:
    case 503: {
      // Keep machine-readable details (failing gate checks, issues, services) so the agent can act on them.
      const { error, message, ...details } = body as Record<string, unknown>;
      delete details.action;
      const head = (message as string | undefined) ?? (error as string | undefined) ?? `HTTP ${result.status}`;
      const code = error && message ? ` [${String(error)}]` : "";
      return Object.keys(details).length ? `${head}${code}\n${JSON.stringify(details, null, 2)}` : `${head}${code}`;
    }
    default:
      return `The Launchpad API answered ${result.status}${body.error ? ` (${body.error})` : ""}.`;
  }
}
