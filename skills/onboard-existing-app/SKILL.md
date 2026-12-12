---
name: onboard-existing-app
description: Bring an existing app in any language onto Launchpad, changing only what org policy requires
---
# Onboard an existing app

Use this when the user already has working code, with or without a Dockerfile, Compose file, Helm chart or other deployment setup. The goal is a compliant app that behaves exactly as before.

## Rules for changing someone else's code

- Change the build and deployment files first: Dockerfile, .dockerignore, launchpad.yaml. Touch application code only when policy cannot be met otherwise, and keep each code change small.
- Never change business logic, public APIs, database schemas or dependencies' major versions as part of onboarding.
- Keep the existing build tool, package manager and lockfile. Do not migrate npm to pnpm, Maven to Gradle, and so on.
- Explain every change and why policy needs it. Group them so the user can review them as one pull request.
- If something cannot be made compliant without a real redesign (for example the app writes data to its own disk), stop and describe the options instead of rewriting it.

## 1. Inventory the repository

Find and read, without changing anything yet:

- Language, framework, build tool and lockfile (package.json, requirements.txt or pyproject.toml, go.mod, pom.xml or build.gradle, *.csproj, Cargo.toml, Gemfile, composer.json).
- Existing Dockerfiles, Containerfiles, docker-compose.yml, Procfile, Helm charts, Kubernetes manifests, CI pipelines.
- How the app starts, which port it listens on, and whether it has a health endpoint.
- Configuration: environment variables, config files, .env files, hard-coded hosts or credentials.
- State: what it stores on local disk, which databases, caches and queues it uses.
- Every separate process (web, worker, scheduler).

Also call `list_company_context` with the projectId and read every `required` document. The company's rules (security, style, design) apply to the changes you make, not to rewriting the existing app.

## 2. Run the check on what exists

Call `check_compliance` with the projectId and the current Dockerfile(s), .dockerignore, launchpad.yaml and Renovate config (whichever exist). Missing files are reported as findings. This list is your plan.

## 3. Map the existing setup

| Existing setup | Launchpad equivalent |
| --- | --- |
| docker-compose service with a build or image | an entry under `services` |
| Compose `ports: ["3000:3000"]` | `port: 3000`, plus `ingress` only on the service users open in a browser |
| Calls to another Compose service (`http://api:3000`) | `http://api` (port 80) or `LAUNCHPAD_API_URL`; see the `multi-service-app` skill |
| An nginx or Traefik container that routes `/` and `/api` | drop it: give both services the same `ingress.host` with paths `/` and `/api` |
| `depends_on`, `links`, `networks` | nothing; services in an environment reach each other, and should retry until a dependency is ready |
| Compose volumes | `/tmp` for scratch space (`tmpSize`), a `bucket` or a database for anything that must survive a restart |
| A cron or scheduler container | a `jobs` entry with the same image, a `schedule` and the command it runs |
| A migration step or init script before the app starts | an `initContainers` entry on the service |
| A proxy, log shipper or other helper container next to the app | a `sidecars` entry on the service |
| Compose ports that are not HTTP (gRPC, AMQP, UDP) | `ports` on the service; `public: true` only where the cluster allows load balancers |
| Compose postgres or mysql container | `kind: postgres` dependency (MySQL apps need a port to PostgreSQL or a platform request; ask the user) |
| Compose redis container | `kind: redis` dependency |
| Local disk uploads, S3, MinIO | `kind: bucket` dependency |
| Procfile or extra command (worker, scheduler) | another service with the same image and its own `command` |
| .env values | plain settings go in `env`; settings that differ per environment and that only a person knows (a partner account id, a tenant URL) are declared under `inputs` and read with `inputEnv`, and a person fills them in; database and cache credentials come from catalog injection; every other secret is declared under `secrets` from a store in `list_secret_stores` and read with `secretEnv`, never Git |
| Hard-coded database host or URL | read the injected variable, for example `DB_URL` |
| Kubernetes or Helm manifests | not needed; the platform renders them from launchpad.yaml |

When an injected variable name differs from what the app reads, prefer a small config change that reads the new name, with the old name as a fallback, or map it in `command` (for example `sh -c 'export DATABASE_URL="$DB_URL"; exec ./app'` only when the image has a shell).

## 4. Fix the container build

Load `containerize-app` and adjust the existing Dockerfile rather than replacing it, unless it cannot be fixed. Common fixes:

- `FROM x:latest`: pin the version the app already uses and its digest, on an allowed base image.
- Runs as root: add a numeric non-root `USER` and make sure files the app needs are readable by it.
- Writes to its own directories at runtime: point those writes at `/tmp` (caches, temp files) or a bucket (anything that must survive a restart).
- Secrets in ENV or ARG: remove them; read from the environment at runtime, filled by `secretEnv`. If a real credential was committed, tell the user to rotate it.
- No health endpoint: add the smallest possible GET /healthz handler, or point `healthCheck.path` at an existing cheap endpoint.

## 5. Write launchpad.yaml, then check again

Follow steps 6, 7 and 8 of `launchpad-workflow`. An existing Renovate or Dependabot setup is replaced by the renovate.json from `get_renovate_config`; keep the team's own package rules (pins, allowedVersions, labels) only where they do not set auto-merge or release-age options, and tell the user what you dropped. Repeat `check_compliance` until `compliant` is true, then summarize for the user: what changed, what policy required it, and any warnings left with the reason.
