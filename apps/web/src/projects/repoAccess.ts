import type { RepoAccess } from "../api.js";
import type { Tone } from "../lib/ui.js";

/** A short badge for a project's last source repository check. */
export function repoAccessBadge(access: RepoAccess | null | undefined): { tone: Tone; label: string } {
  if (!access) return { tone: "neutral", label: "Not checked" };
  switch (access.status) {
    case "accessible":
      return { tone: "ok", label: access.visibility ? `Readable, ${access.visibility}` : "Readable" };
    case "not_found":
      return { tone: "error", label: "Not readable" };
    case "changed":
      return { tone: "error", label: "Repository changed" };
    case "unsupported_host":
      return { tone: "neutral", label: "Host not checked" };
    case "error":
      return { tone: "warn", label: "Check failed" };
  }
}

/** Whether the panel should draw attention: a deploy may be refused, or provenance may not match. */
export function repoAccessNeedsAttention(access: RepoAccess | null | undefined): boolean {
  return !!access && (access.status === "not_found" || access.status === "changed" || access.status === "error");
}

/** How Launchpad read the repository, in words. */
export function repoAccessVia(access: RepoAccess): string | undefined {
  if (access.via === "app") return "through Launchpad's GitHub App";
  if (access.via === "token") return "with Launchpad's source check token";
  if (access.via === "anonymous") return "without credentials, so private repositories look missing";
  return undefined;
}
