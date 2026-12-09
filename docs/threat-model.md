# Threat model

What Launchpad protects, who might attack it, and what stops them. Review it
when a feature adds a new way in, a new credential or a new kind of actor.

## What is worth protecting

| Asset | Why it matters |
| --- | --- |
| The GitOps repository write credential | Whoever writes there decides what runs on every cluster |
| Cluster agent tokens | Each lets a caller report status for one cluster |
| Agent OAuth tokens | Each acts as a person, with that person's roles |
| Sessions and the local admin | Full control of the platform |
| Gate results, promotions and waivers | They decide which images reach prod |
| The audit log | The record auditors and incident responders rely on |
| Hosted apps' secrets | Live in the organization's secret manager; Launchpad never holds them |

## Who and what we defend against

1. **An AI agent that goes wrong**: prompt injection from a README or an issue,
   a loop, or a model mistake.
2. **A developer reaching past their role**, by accident or on purpose.
3. **A website attacking a signed-in person's browser** (cross-site requests,
   clickjacking).
4. **Stolen tokens**: an agent token, a session cookie or a cluster token.
5. **A compromised dependency or image** in Launchpad or in a hosted app.
6. **A compromised workload** in a hosted app trying to move sideways.
7. **Someone covering their tracks** in the audit log.

## Controls

### Agents (1, 4)

- Agents hold OAuth tokens bound to the MCP resource, approved by a person,
  short-lived and refreshable, revocable per agent or all at once.
- Agents act with the person's roles and never more. A fixed list of actions
  is human-only regardless of roles ([agents.md](agents.md)).
- Deploys to approval tiers (prod by default) wait for a person; by default a
  different person from the one the agent acts for.
- Per-agent request and deploy limits; a kill switch for all agents.
- Credentials never pass through agents: the spec names secrets in a store,
  and credential-like env names are rejected.
- Every agent call is audited with the tool name.

### People and roles (2)

- Role bindings at company, department, team and project scope; every check is
  made by the API, not the UI. Denials are audited.
- Prod promotion, waivers and threshold changes are separate actions with
  separate roles; nobody approves their own waiver.
- Placement refuses deploys that do not fit unless someone with
  `cluster.manage` overrides it with a reason.

### Browser sessions (3, 4)

- Cookies are `HttpOnly`, `Secure` in production and `SameSite=Lax`.
- Writes with a session cookie are refused when the browser marks them
  cross-site or the `Origin` differs from the app.
- API responses send `X-Frame-Options: DENY`, a `default-src 'none'` CSP,
  `nosniff`, `no-referrer`, HSTS when served over https, and `no-store`.
- Sessions end after 12 hours (`LAUNCHPAD_SESSION_HOURS`) and after 60 idle
  minutes (`LAUNCHPAD_SESSION_IDLE_MINUTES`). **Sign out everywhere** ends all
  of a person's sessions.
- Local sign-in needs MFA; sign-in is rate limited and every attempt audited.
- Each person has an API request limit (`LAUNCHPAD_RATE_LIMIT_PER_MINUTE`).

### Supply chain (5)

See [supply-chain.md](supply-chain.md): pinned actions, signed images and
attestations, SBOMs, OSV scanning with automatic patch upgrades, and a gate
that refuses known-malicious packages.

### Hosted workloads (6)

- Restricted Pod Security, non-root, read-only root filesystem, no
  capabilities, no service account token.
- Default-deny network policies with declared egress only; no LoadBalancer or
  NodePort services.
- Secret stores are scoped to one namespace, and keys to the project and tier.
- Runtime monitoring and gates before prod ([runtime.md](runtime.md)).

### Audit (7)

- Append-only by database triggers, hash-chained, verifiable on demand and
  exportable ([audit.md](audit.md)).

## Known gaps and accepted risks

- Rate limits are per API replica and in memory. With several replicas the
  effective limit is the limit times the replica count.
- The database role Launchpad runs as owns its tables, so a person with that
  role's password can drop the audit triggers. The hash chain shows it; export
  the log to storage you control to keep an independent copy.
- Environment inputs are stored in the database and in Git. They must never be
  credentials; credential-like names are refused, but a determined user can
  still paste a secret into an input.
- Launchpad confirms secret values exist only after the cluster tries to read
  them, so the first deploy of a new secret may start before its value is in
  the store. The environment shows it as waiting and owners are alerted.
- Agent approvals are checked when the request is approved. The approved spec
  runs against the images admitted at that moment, which may be newer than when
  the agent asked; the GitOps commit records what ran.

## Reporting a vulnerability

See [SECURITY.md](https://github.com/23brewert/agentic-launchpad/blob/main/SECURITY.md).
