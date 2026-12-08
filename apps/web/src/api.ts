import type { Project } from "@launchpad/core";
import type { ConnectInfo } from "./connect/clients.js";

export interface Me {
  userId: string;
  email: string;
  name: string;
  groups: string[];
  source: "oidc" | "local";
}

export interface Providers {
  oidc: boolean;
  local: boolean;
}

export interface ConnectedAgent {
  id: string;
  clientId: string;
  clientName: string;
  scope: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface AgentRequest {
  clientName: string;
  clientId: string;
  verifiedClientId: boolean;
  redirectTo: string;
  scope: string;
  resource: string;
}

export type LocalLoginResult = { mfa: "verify" } | { mfa: "enroll"; secret: string; otpauthUrl: string };

/** An HTTP error from the API, with the API's error code when it sent one. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

/** The API could not be reached at all (not running, or the dev proxy failed). */
export class ApiUnreachableError extends Error {}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, {
      credentials: "same-origin",
      ...init,
      headers: init.body ? { "content-type": "application/json" } : {},
    });
  } catch {
    throw new ApiUnreachableError("network");
  }
  const body = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
  if (!response.ok) {
    // The Vite dev proxy answers 5xx without a JSON body when the API is down.
    if (response.status >= 500 && !body?.error) throw new ApiUnreachableError(`http_${response.status}`);
    throw new ApiError(response.status, body?.error ?? `http_${response.status}`);
  }
  return body as T;
}

export const api = {
  me: () => request<Me>("/api/v1/me"),
  providers: () => request<Providers>("/auth/providers"),
  projects: () => request<{ items: Project[] }>("/api/v1/projects"),
  connect: () => request<ConnectInfo>("/api/v1/connect"),
  agents: () => request<{ items: ConnectedAgent[] }>("/api/v1/oauth/agents"),
  revokeAgent: (id: string) => request<null>(`/api/v1/oauth/agents/${id}`, { method: "DELETE" }),
  agentRequest: (sealed: string) => request<AgentRequest>(`/api/v1/oauth/request?request=${encodeURIComponent(sealed)}`),
  agentDecision: (sealed: string, approve: boolean) =>
    request<{ redirectTo: string }>("/api/v1/oauth/decision", {
      method: "POST",
      body: JSON.stringify({ request: sealed, approve }),
    }),
  localLogin: (email: string, password: string) =>
    request<LocalLoginResult>("/auth/local/login", { method: "POST", body: JSON.stringify({ email, password }) }),
  localMfa: (code: string) => request<{ ok: true }>("/auth/local/mfa", { method: "POST", body: JSON.stringify({ code }) }),
  logout: () => request<{ ok: true }>("/auth/logout", { method: "POST", body: "{}" }),
};

/** Full-page redirect into the OIDC flow; the API sends the browser back to returnTo. */
export function oidcLoginUrl(returnTo: string): string {
  return `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
}
