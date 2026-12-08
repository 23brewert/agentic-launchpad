import { isIP } from "node:net";
import { z } from "zod";

const MAX_DOCUMENT_BYTES = 64 * 1024;
const FETCH_TIMEOUT_MS = 5000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:"]);

/** A client_id that is an https URL with a path points at a Client ID Metadata Document. */
export function isMetadataDocumentUrl(clientId: string): boolean {
  try {
    const url = new URL(clientId);
    return url.protocol === "https:" && url.pathname !== "/" && !url.hash;
  } catch {
    return false;
  }
}

/** https anywhere, http only on loopback (RFC 8252), or a native app scheme such as cursor:. */
export function validRedirectUri(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || BLOCKED_SCHEMES.has(url.protocol)) return false;
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") return LOOPBACK_HOSTS.has(url.hostname);
  return true;
}

/** Exact match, except loopback redirects may use any port (RFC 8252 section 7.3). */
export function redirectUriAllowed(requested: string, registered: string[]): boolean {
  if (registered.includes(requested)) return true;
  let req: URL;
  try {
    req = new URL(requested);
  } catch {
    return false;
  }
  if (req.protocol !== "http:" || !LOOPBACK_HOSTS.has(req.hostname)) return false;
  return registered.some((candidate) => {
    try {
      const reg = new URL(candidate);
      return (
        reg.protocol === "http:" &&
        reg.hostname === req.hostname &&
        reg.pathname === req.pathname &&
        reg.search === req.search
      );
    } catch {
      return false;
    }
  });
}

const MetadataDocument = z.object({
  client_id: z.string(),
  client_name: z.string().trim().min(1).max(200).optional(),
  redirect_uris: z.array(z.string().max(2048)).min(1).max(20),
});

function isPrivateHost(hostname: string): boolean {
  // Literal addresses are never legitimate metadata hosts; names are resolved by the platform's egress policy.
  return LOOPBACK_HOSTS.has(hostname) || isIP(hostname.replace(/^\[|\]$/g, "")) !== 0 || !hostname.includes(".");
}

/**
 * Fetches and validates a Client ID Metadata Document. The document must name
 * itself as client_id. Redirects are refused and the size and time are capped,
 * since the URL comes from an unauthenticated caller.
 */
export async function fetchClientMetadata(
  clientId: string,
  fetchImpl: typeof fetch,
): Promise<{ clientId: string; clientName: string; redirectUris: string[] } | undefined> {
  const url = new URL(clientId);
  if (isPrivateHost(url.hostname)) return undefined;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      redirect: "error",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
  } catch {
    return undefined;
  }
  if (!response.ok) return undefined;
  const text = await response.text();
  if (text.length > MAX_DOCUMENT_BYTES) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = MetadataDocument.safeParse(json);
  if (!parsed.success || parsed.data.client_id !== clientId) return undefined;
  if (!parsed.data.redirect_uris.every(validRedirectUri)) return undefined;
  return {
    clientId,
    clientName: parsed.data.client_name ?? url.hostname,
    redirectUris: parsed.data.redirect_uris,
  };
}
