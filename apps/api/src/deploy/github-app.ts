import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { GitOpsError } from "./gitops.js";

export interface GitHubAppOptions {
  /** The App's ID (a number) or its client ID (Iv23...). Both work as the JWT issuer. */
  appId: string;
  /** Installation of the App on the account that owns the GitOps repository. */
  installationId: string;
  /** The App's private key, PEM (PKCS#1 or PKCS#8). */
  privateKey: string;
  /** REST base, https://api.github.com or a GitHub Enterprise Server /api/v3 URL. */
  apiUrl?: string;
  /** Narrow each token to this repository name (without the owner) and contents: write. */
  repository?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

const b64url = (input: Buffer | string) => Buffer.from(input).toString("base64url");

/**
 * Mints GitHub App installation tokens for the GitOps writer. Each token lasts
 * an hour; a new one is minted five minutes before the old one expires, so no
 * long-lived credential tied to a person is ever stored.
 */
export class GitHubAppTokenSource {
  private readonly key: KeyObject;
  private readonly api: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cached: { token: string; expiresAt: number } | undefined;
  private pending: Promise<string> | undefined;

  constructor(private readonly options: GitHubAppOptions) {
    if (!/^(\d+|Iv[\w.]+)$/.test(options.appId)) throw new GitOpsError("GitHub App ID must be the numeric App ID or its client ID");
    if (!/^\d+$/.test(options.installationId)) throw new GitOpsError("GitHub App installation ID must be a number");
    try {
      this.key = createPrivateKey(options.privateKey);
    } catch {
      throw new GitOpsError("GitHub App private key is not a valid PEM key");
    }
    this.api = (options.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
  }

  /** A short JWT that proves we hold the App's key; GitHub allows at most ten minutes. */
  appJwt(): string {
    const iat = Math.floor(this.now() / 1000) - 60; // allow for clock drift
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const payload = b64url(JSON.stringify({ iat, exp: iat + 540, iss: this.options.appId }));
    const signature = createSign("RSA-SHA256").update(`${header}.${payload}`).sign(this.key);
    return `${header}.${payload}.${b64url(signature)}`;
  }

  async token(): Promise<string> {
    if (this.cached && this.cached.expiresAt - this.now() > 5 * 60_000) return this.cached.token;
    // Concurrent deploys share one mint.
    this.pending ??= this.mint().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async mint(): Promise<string> {
    const res = await this.fetchImpl(`${this.api}/app/installations/${this.options.installationId}/access_tokens`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.appJwt()}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "agentic-launchpad",
        "content-type": "application/json",
      },
      body: JSON.stringify(
        this.options.repository ? { repositories: [this.options.repository], permissions: { contents: "write" } } : {},
      ),
    });
    const json = (await res.json().catch(() => ({}))) as { token?: string; expires_at?: string; message?: string };
    if (res.status !== 201 || !json.token || !json.expires_at) {
      throw new GitOpsError(`GitHub App token request failed with ${res.status}: ${json.message ?? "no message"}`);
    }
    this.cached = { token: json.token, expiresAt: Date.parse(json.expires_at) };
    return json.token;
  }
}
