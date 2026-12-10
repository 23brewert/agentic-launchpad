# Logs and events

People and AI agents can read a deployment's pod logs and Kubernetes events to find out why it does not work: a crash loop, an image that will not pull, a dependency that never became ready, or an app that cannot reach its database.

## Where to find them

- **Portal:** on a project page, each placed environment has a **Logs** button. Pick every pod or one service or dependency, how many lines, and whether to read the container instance before its last restart. **Follow** adds new lines every few seconds. Warning events are listed first.
- **MCP:** `get_logs` with the project, the environment name, and optionally `service`, `pod`, `tailLines`, `sinceSeconds` and `previous`.
- **API:** `GET /api/v1/projects/:id/environments/:env/logs?service=api&tailLines=200&previous=true`.

Each pod lists its containers with restart count, why the last instance ended (for example `OOMKilled (exit 137)`) and why it is waiting (`CrashLoopBackOff`, `ImagePullBackOff`). With no `service`, every pod in the namespace is included, so dependency pods such as Redis or PostgreSQL show up too.

## Who can read them

The `project.logs` permission, which `project_maintainer`, `developer` and `security_admin` have, along with platform admins. Viewers and approvers do not. An agent reads logs with the permissions of the person it acts for. Every read is recorded in the audit log as `logs.read`, with the environment, cluster and service.

Logs can contain whatever an app printed, secrets included. Keep credentials out of logs; the `get_logs` tool tells agents not to repeat values that look like credentials.

## How it works

Launchpad never connects into a cluster. When someone asks for logs, the API leaves a request for the cluster's agent, which picks it up over its existing outbound connection (a long poll), reads the logs with its own service account and posts them back. The answer is handed out once and then cleared from the database.

The agent only reads namespaces Launchpad manages (labelled `app.kubernetes.io/managed-by: agentic-launchpad`), so it cannot be used to read other workloads' logs. It returns at most 2000 lines and 256 KiB per container and 20 pods per request. It needs two permissions from `deploy/cluster-agent/rbac.yaml`: `get` on `pods/log` and `list` on `events`.

To turn log reading off on a cluster, set `LAUNCHPAD_LOGS=off` on the agent. The portal and `get_logs` then answer that the agent did not respond.

## When it does not answer

`agent_unavailable` means the agent did not answer within 20 seconds. Check that it runs this control plane's version and that its manifest was re-applied after upgrading (the permissions above). `agent_failed` passes on the agent's reason, for example a namespace that does not exist yet because Fleet has not applied the deploy.
