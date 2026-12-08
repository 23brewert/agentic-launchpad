/**
 * Calls the Launchpad REST API with the agent's own credentials. The MCP server
 * holds no privileges of its own: every tool call is authorized by the API
 * against the roles of the developer who owns the token.
 */
export interface ApiClient {
  get(path: string): Promise<ApiResult>;
  post(path: string, body: unknown): Promise<ApiResult>;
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
  };
}

/** Turns an API error into a sentence an agent can act on. */
export function describeApiError(result: ApiResult): string {
  const body = (result.body ?? {}) as { error?: string; message?: string; action?: string; issues?: unknown };
  switch (result.status) {
    case 401:
      return "Launchpad rejected the access token. Reconnect the Launchpad MCP server in your client to sign in again.";
    case 403:
      return `Not allowed: the token owner's roles do not grant ${body.action ?? "this action"} here. Ask an org unit admin for a role binding.`;
    case 404:
      return body.message ?? "Not found.";
    case 400:
    case 409:
      return `${body.message ?? body.error ?? "Invalid request"}${body.issues ? `: ${JSON.stringify(body.issues)}` : ""}`;
    default:
      return `The Launchpad API answered ${result.status}${body.error ? ` (${body.error})` : ""}.`;
  }
}
