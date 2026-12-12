import type { ScimGroupInput, ScimGroupRow, ScimUserInput, ScimUserRow } from "@launchpad/db";

/** SCIM 2.0 (RFC 7643, RFC 7644) shapes and the small parsing Launchpad needs. Pure, for tests. */

export const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
export const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
export const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
export const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";
export const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
  }
}

export function errorBody(status: number, detail: string, scimType?: string) {
  return { schemas: [ERROR_SCHEMA], status: String(status), ...(scimType ? { scimType } : {}), detail };
}

export function userResource(u: ScimUserRow, base: string) {
  return {
    schemas: [USER_SCHEMA],
    id: u.id,
    ...(u.externalId ? { externalId: u.externalId } : {}),
    userName: u.scimUserName ?? u.email,
    name: { formatted: u.name },
    displayName: u.name,
    emails: [{ value: u.email, type: "work", primary: true }],
    active: !u.disabled,
    groups: u.scimGroups.map((display) => ({ display })),
    meta: { resourceType: "User", created: u.createdAt.toISOString(), lastModified: (u.lastLoginAt ?? u.createdAt).toISOString(), location: `${base}/Users/${u.id}` },
  };
}

export function groupResource(g: ScimGroupRow & { members: string[] }, base: string, withMembers = true) {
  return {
    schemas: [GROUP_SCHEMA],
    id: g.id,
    ...(g.externalId ? { externalId: g.externalId } : {}),
    displayName: g.displayName,
    ...(withMembers ? { members: g.members.map((value) => ({ value, $ref: `${base}/Users/${value}`, type: "User" })) } : {}),
    meta: { resourceType: "Group", created: g.createdAt.toISOString(), lastModified: g.updatedAt.toISOString(), location: `${base}/Groups/${g.id}` },
  };
}

type Json = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function primaryEmail(emails: unknown): string | undefined {
  if (!Array.isArray(emails)) return undefined;
  const list = emails.filter((e): e is Json => !!e && typeof e === "object");
  const pick = list.find((e) => e.primary === true) ?? list.find((e) => e.type === "work") ?? list[0];
  return str(pick?.value);
}

function displayNameOf(body: Json): string | undefined {
  const name = body.name as Json | undefined;
  const joined = [str(name?.givenName), str(name?.familyName)].filter(Boolean).join(" ");
  return str(body.displayName) ?? str(name?.formatted) ?? (joined || undefined);
}

function bool(v: unknown, fallback: boolean): boolean {
  if (typeof v === "boolean") return v;
  if (v === "true" || v === "True") return true;
  if (v === "false" || v === "False") return false;
  return fallback;
}

/** A user from a POST or PUT body. The email falls back to userName when it looks like one. */
export function userInputFrom(body: unknown, current?: ScimUserInput): ScimUserInput {
  if (!body || typeof body !== "object") throw new ScimError(400, "body must be a SCIM User", "invalidSyntax");
  const b = body as Json;
  const userName = str(b.userName) ?? current?.userName;
  if (!userName) throw new ScimError(400, "userName is required", "invalidValue");
  const email = primaryEmail(b.emails) ?? (userName.includes("@") ? userName : current?.email);
  if (!email) throw new ScimError(400, "an email is required (emails, or a userName that is an email)", "invalidValue");
  return {
    userName,
    email,
    name: displayNameOf(b) ?? current?.name ?? userName,
    externalId: str(b.externalId) ?? (current ? current.externalId : null),
    active: bool(b.active, current?.active ?? true),
  };
}

export function currentUserInput(u: ScimUserRow): ScimUserInput {
  return { userName: u.scimUserName ?? u.email, email: u.email, name: u.name, externalId: u.externalId, active: !u.disabled };
}

interface PatchOp {
  op: string;
  path?: string;
  value?: unknown;
}

function opsOf(body: unknown): PatchOp[] {
  const ops = (body as Json | undefined)?.Operations;
  if (!Array.isArray(ops)) throw new ScimError(400, "Operations is required", "invalidSyntax");
  return ops.map((o) => {
    const op = String((o as Json).op ?? "").toLowerCase();
    if (!["add", "replace", "remove"].includes(op)) throw new ScimError(400, `unsupported op ${String((o as Json).op)}`, "invalidSyntax");
    return { op, ...((o as Json).path ? { path: String((o as Json).path) } : {}), value: (o as Json).value };
  });
}

/** Applies a PATCH to a user. Supports the attributes IdPs send: active, userName, externalId, name, displayName, emails. */
export function patchUser(current: ScimUserInput, body: unknown): ScimUserInput {
  const next = { ...current };
  for (const { op, path, value } of opsOf(body)) {
    if (op === "remove") continue; // nothing Launchpad keeps can be removed
    const changes: Json = path ? { [path]: value } : ((value as Json) ?? {});
    for (const [key, v] of Object.entries(changes)) {
      const k = key.replace(/^urn:ietf:params:scim:schemas:core:2\.0:User:/, "");
      if (k === "active") next.active = bool(v, next.active);
      else if (k === "userName" && str(v)) next.userName = str(v)!;
      else if (k === "externalId") next.externalId = str(v) ?? null;
      else if (k === "displayName" && str(v)) next.name = str(v)!;
      else if (k === "name.formatted" && str(v)) next.name = str(v)!;
      else if (k === "name" && v && typeof v === "object") next.name = displayNameOf({ name: v }) ?? next.name;
      else if (k === "emails") next.email = primaryEmail(v) ?? next.email;
      else if (/^emails\[.*\]\.value$/.test(k) && str(v)) next.email = str(v)!;
    }
  }
  return next;
}

function memberIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((m) => str((m as Json)?.value)).filter((id): id is string => !!id);
}

/** A group from a POST or PUT body. */
export function groupInputFrom(body: unknown): ScimGroupInput {
  const b = (body ?? {}) as Json;
  const displayName = str(b.displayName);
  if (!displayName) throw new ScimError(400, "displayName is required", "invalidValue");
  return { displayName, externalId: str(b.externalId) ?? null, members: memberIds(b.members) };
}

/** Applies a PATCH to a group: displayName, externalId and members (add, remove by filter or list, replace). */
export function patchGroup(current: ScimGroupInput, body: unknown): ScimGroupInput {
  const next = { ...current, members: [...current.members] };
  for (const { op, path, value } of opsOf(body)) {
    const filtered = path ? /^members\[value eq "([^"]+)"\]$/.exec(path) : null;
    if (filtered) {
      if (op === "remove") next.members = next.members.filter((m) => m !== filtered[1]);
      continue;
    }
    if (path === "members" || (!path && value && typeof value === "object" && "members" in (value as Json))) {
      const ids = memberIds(path ? value : (value as Json).members);
      if (op === "add") next.members = [...new Set([...next.members, ...ids])];
      else if (op === "replace") next.members = [...new Set(ids)];
      else next.members = ids.length ? next.members.filter((m) => !ids.includes(m)) : [];
      continue;
    }
    if (op === "remove") continue;
    const changes: Json = path ? { [path]: value } : ((value as Json) ?? {});
    if (str(changes.displayName)) next.displayName = str(changes.displayName)!;
    if ("externalId" in changes) next.externalId = str(changes.externalId) ?? null;
  }
  return next;
}

/** The filters IdPs use to look a resource up: attr eq "value". Anything else is refused. */
export function parseFilter(filter: string | undefined, allowed: readonly string[]): Record<string, string> | undefined {
  if (!filter) return undefined;
  const match = /^\s*([A-Za-z.[\]" ]+?)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
  if (!match) throw new ScimError(400, "only filters of the form attribute eq \"value\" are supported", "invalidFilter");
  const attr = match[1]!.replace(/\s+/g, "").replace(/^emails\[type eq"work"\]\.value$/i, "emails.value");
  const key = allowed.find((a) => a.toLowerCase() === attr.toLowerCase());
  if (!key) throw new ScimError(400, `filtering on ${attr} is not supported`, "invalidFilter");
  return { [key]: match[2]!.replace(/\\(.)/g, "$1") };
}

export function serviceProviderConfig(docsUrl: string) {
  return {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    documentationUri: docsUrl,
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "A token created under Admin, Identity provisioning.", primary: true }],
  };
}
