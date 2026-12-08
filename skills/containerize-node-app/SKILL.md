---
name: containerize-node-app
description: Write a Dockerfile for a Node.js service that passes the default Launchpad build policy
---
# Containerize a Node.js app

Use this when a Node.js service has no Dockerfile or its Dockerfile fails policy.

1. Use a multi-stage build. Build with the approved Node LTS image, run on the approved distroless or slim Node runtime image. Pin both by digest.
2. Install with a lockfile (`npm ci`, `pnpm install --frozen-lockfile`).
3. Run as a non-root user and expose a single port.
4. Add a `/healthz` endpoint and declare it in `launchpad.yaml`.
5. Never copy `.env` files or secrets into the image.
