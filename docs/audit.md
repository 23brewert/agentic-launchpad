# Audit log

Every change, every refusal, every sign-in and every agent call is written to
the `audit_events` table. Nobody, including Launchpad itself, can change or
remove an event once written.

## What protects it

- **Append only.** Database triggers refuse `UPDATE`, `DELETE` and `TRUNCATE`
  on the table. Only the table's owner can drop them. Launchpad runs its
  migrations with its own database role, so that role owns the table: the hash
  chain below is what shows if anyone with that role rewrote history.
- **Hash chain.** Each event carries a sequence number, the hash of the event
  before it and its own SHA-256 hash over its fields. The database computes
  them under a lock, so concurrent writers cannot fork the chain.
- **Check it any time.** `GET /api/v1/audit/verify` (or **Verify chain** on the
  Audit page) recomputes every hash and reports the first problems: a changed
  event, a missing one, or one out of order. Events written before this release
  are counted as `unchained` and not checked.

The chain shows tampering; it cannot prevent someone with superuser access to
the database from rewriting the whole chain. Export the log to storage you
control (a SIEM or a write-once bucket) regularly, and compare the last hash
you exported with the current chain.

## Export

`GET /api/v1/audit/export?format=jsonl|csv&from=<ISO time>&to=<ISO time>`
streams events in order, as JSON lines (default) or CSV. Each row has `id`,
`chain_seq`, `at`, `actor_type`, `actor`, `action`, `resource_type`,
`resource_id`, `decision`, `detail`, `prev_hash` and `hash`. CSV cells that
start with `=`, `+`, `-` or `@` are prefixed with `'` so spreadsheets do not run
them. Exports are audited too (`audit.export`).

Needs `audit.read` on the company (security admins and auditors).

To ship events to a SIEM, run the export on a schedule with `from` set to the
last run's time, or read the table directly with a read-only database role.

## What is recorded

| Actor type | Examples |
| --- | --- |
| `user` | Sign-ins and failures, every change made in the portal or API, refusals (`decision: deny`), exports |
| `agent` | Every call made with an agent token, as `mcp.<tool>` with the client, route, status and duration, plus each change it made |
| `system` | The gate worker, auto-teardown and demo data |

Secret values and input values are never written to the log, only their names.
