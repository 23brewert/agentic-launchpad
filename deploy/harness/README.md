# Harness CD for Launchpad

Deploys Launchpad's own control plane with Harness CD, from the signed Helm
chart and images that the Release workflow publishes to ghcr.io. See
[docs/harness.md](../../docs/harness.md) for the walkthrough.

| File | Harness entity |
| --- | --- |
| `service.yaml` | Service: the OCI chart plus a values file per environment |
| `environments.yaml` | Staging and production environments |
| `infrastructure.yaml` | Infrastructure definitions (cluster connector, namespace, release name) |
| `pipeline.yaml` | Pipeline: verify signatures, approve production, Helm deploy, smoke test, roll back on failure |
| `values/` | Example Helm values per environment, named after the environment identifier. Keep yours in the repository the service's `launchpad_config_repo` connector points at. |
