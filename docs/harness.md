# Deploying Launchpad with Harness

[`deploy/harness`](../deploy/harness) has a Harness CD pipeline for
Launchpad's own control plane, for organizations that run their deployments in
Harness. It deploys the signed releases that GitHub Actions publishes; Harness
never rebuilds Launchpad, so every image and chart keeps its signature and
provenance.

What the pipeline does for a release such as `0.2.0`:

1. **Verify signatures.** `cosign verify` on the chart and the four control
   plane images, requiring the release workflow of this repository as the
   signer. A tampered or unsigned artifact stops the deploy.
2. **Approve production.** A Harness approval step for environments of type
   Production. The person who started the pipeline cannot approve it.
3. **Helm deploy.** The chart from `oci://ghcr.io/23brewert/agentic-launchpad/charts`
   at that version, with the values file of the target environment.
4. **Smoke test.** Waits until the portal answers on its public URL.
5. **Roll back** to the previous Helm release if any step fails.

## Set up

1. **Connectors.**
   - A Helm OCI connector `ghcr_oci` for `oci://ghcr.io`. Public packages need
     no credentials.
   - A Kubernetes cluster connector per environment
     (`launchpad_cluster_staging`, `launchpad_cluster_production`), or change
     the infrastructure type to `KubernetesGcp`, `KubernetesAzure` or
     `KubernetesAws`.
   - A Git connector `launchpad_config_repo` for the repository that holds your
     values files.
2. **Values.** Copy [`deploy/harness/values`](../deploy/harness/values) into
   that repository at the same path and edit them. Values only name Secrets;
   create the Secrets first ([install.md](install.md#3-create-the-secrets)).
3. **Entities.** Import `service.yaml`, `environments.yaml` (one entity per
   document), `infrastructure.yaml` and `pipeline.yaml`, or create them in the
   UI and paste the YAML. Change `orgIdentifier` and `projectIdentifier` to
   yours.
4. **Approvers.** Create the user group `launchpad_release_approvers`.
5. **Delegate.** The verification and smoke test steps run on the delegate and
   need `cosign` and `curl`.

Run the pipeline with the version to deploy and the environment. Deploy to
staging first, then production.

## Following releases

Trigger the pipeline from a Harness trigger on new chart versions in the
`ghcr_oci` connector, filtered to stable versions (no `-rc` or `-preview`) for
production. Release candidates can go to staging automatically.
