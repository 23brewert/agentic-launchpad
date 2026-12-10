# Company context for agents

Company context is the organization's own guidance for AI agents: design
guidelines, security rules, engineering standards, language and writing style,
compliance notes. Admins write it once in the portal; every agent connected to
Launchpad reads the documents that apply to the project it works on, over MCP,
before it changes anything.

It complements Launchpad's policy checks. Policy decides what may be deployed
and is enforced by the gates; context tells the agent how your organization
wants the work done, such as which component library to use, how to log, or
the tone of error messages.

## Documents

Open **Govern > Company context** and press **Add a document**.

| Field | Meaning |
| --- | --- |
| Title and slug | The name people and agents see. The slug is a short id, unique at its scope. |
| Category | Design guidelines, security rules, engineering standards, language and style, compliance, operations or other. |
| Priority | **Required**: agents read it before every change in a project it applies to. **Reference**: agents read it when the work touches its subject. Keep required documents short; every one costs the agent context on every task. |
| Summary | One or two sentences on what it covers and when to read it. Agents see it in lists and decide from it whether to read a reference document. |
| Document | Markdown, up to 100,000 characters. The editor shows roughly how many tokens an agent spends reading it. |
| Applies to | The whole company, a department or team (and everything beneath it), or one project. |

Write documents as instructions an agent can follow: short rules, examples of
right and wrong, and links to the source of truth (a design system site, a
policy page). Leave out anything secret: every person and agent who can read
a project can read the documents that apply to it.

## Scopes and order

A project gets every document that applies to it, broadest first: the
company's, then each org unit's from the department down to its team, then the
project's own. Inside each scope required documents come first.

Documents apply together. A team or project document adds detail to the
company's; it never relaxes it. If two documents conflict, agents are told to
follow the broader one and tell the user.

## Versions and audit

Every save that changes something adds a version, with an optional note on
what changed. The document page shows the history and any earlier version.
Agents can read an earlier version with `get_context_document` and `version`.

Creating, changing and removing documents is recorded in the audit log as
`context.create`, `context.update` and `context.delete`, with the scope,
version and change note.

## Who can do what

| Who | Can |
| --- | --- |
| Anyone signed in, and their agents | Read the company's documents |
| People with read access to a project, and their agents | Read every document that applies to the project, including department and team documents |
| `platform_admin`, `security_admin` | Manage documents at any scope |
| `org_unit_admin` | Manage documents for their department or team and its projects |
| `project_maintainer` | Manage their project's documents |

Managing documents (`context.manage`) is for people only: an agent's attempt is
refused with `human_only`, so an agent can never rewrite the rules it follows.
See [rbac.md](rbac.md).

## How agents use it

| MCP | Returns |
| --- | --- |
| `list_company_context` | With `projectId`, every document that applies to the project; without it, the company's. Summaries, the list of required documents, and how to apply them. `includeBodies` returns the full text of all. |
| `get_context_document` | One document in full, with its version, priority, category and scope. Pass the `projectId` it was listed for. |
| `launchpad://context/{id}` | The company's documents as MCP resources, for clients that attach resources to a conversation. |

The MCP server's instructions and the `launchpad-workflow` and
`onboard-existing-app` skills tell agents to call `list_company_context` right
after finding the project and to read every required document before writing
code, configuration or user-facing text.

The project page also lists the documents that apply to it, so people see what
their agents were told.

## API

| Method and path | Purpose |
| --- | --- |
| `GET /api/v1/context-documents` | Documents the caller can read directly, with `canManage` |
| `POST /api/v1/context-documents` | Create (`context.manage` at the scope) |
| `GET /api/v1/context-documents/:id` | One document; `?version=` for an earlier one, `?projectId=` to read a document that reaches the caller through a project |
| `GET /api/v1/context-documents/:id/versions` | Version history |
| `PUT /api/v1/context-documents/:id` | Save a new version; moving it needs `context.manage` at the new scope too |
| `DELETE /api/v1/context-documents/:id` | Remove it and its versions |
| `GET /api/v1/projects/:id/context` | Every document that applies to a project; `?include=body` for full text |
| `GET /api/v1/context` | The company's documents |
