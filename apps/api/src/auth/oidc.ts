import * as client from "openid-client";

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes: string;
  groupsClaim: string;
  /** Tests only: allow an http issuer. Production issuers must be https. */
  allowInsecure?: boolean;
}

export interface LoginTransaction {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
}

export interface OidcIdentity {
  issuer: string;
  subject: string;
  email: string;
  name: string;
  groups: string[];
}

/** Authorization code flow with PKCE, state and nonce. Works with PingOne, authentik and any OIDC provider. */
export class OidcProvider {
  private constructor(
    private readonly config: client.Configuration,
    private readonly settings: OidcSettings,
  ) {}

  static async discover(settings: OidcSettings): Promise<OidcProvider> {
    const options = settings.allowInsecure ? { execute: [client.allowInsecureRequests] } : undefined;
    const config = await client.discovery(
      new URL(settings.issuer),
      settings.clientId,
      settings.clientSecret,
      undefined,
      options,
    );
    return new OidcProvider(config, settings);
  }

  async start(returnTo: string): Promise<{ url: string; transaction: LoginTransaction }> {
    const verifier = client.randomPKCECodeVerifier();
    const transaction: LoginTransaction = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      verifier,
      returnTo,
    };
    const url = client.buildAuthorizationUrl(this.config, {
      redirect_uri: this.settings.redirectUri,
      scope: this.settings.scopes,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state: transaction.state,
      nonce: transaction.nonce,
    });
    return { url: url.href, transaction };
  }

  async finish(callbackUrl: URL, transaction: LoginTransaction): Promise<OidcIdentity> {
    const tokens = await client.authorizationCodeGrant(this.config, callbackUrl, {
      pkceCodeVerifier: transaction.verifier,
      expectedState: transaction.state,
      expectedNonce: transaction.nonce,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (!claims) throw new Error("no ID token claims");
    const rawGroups = claims[this.settings.groupsClaim];
    const groups = Array.isArray(rawGroups) ? rawGroups.filter((g): g is string => typeof g === "string") : [];
    const email = typeof claims.email === "string" ? claims.email : "";
    if (!email) throw new Error("ID token has no email claim");
    const name =
      typeof claims.name === "string" ? claims.name : typeof claims.preferred_username === "string" ? claims.preferred_username : email;
    return { issuer: claims.iss, subject: claims.sub, email, name, groups };
  }
}
