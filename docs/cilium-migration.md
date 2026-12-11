# Moving an existing RKE2 cluster from Canal to Cilium

> **Risky and not recommended.** RKE2 does not support changing the CNI of a
> running cluster. Every pod loses its network for the duration, and a mistake
> can leave the cluster without working networking. Prefer a **new cluster
> installed with `cni: cilium`** and move the workloads to it (register it in
> Launchpad, redeploy each environment there, then retire the old cluster).
> Use the steps below only for a lab or a cluster you can rebuild.

Launchpad's runtime monitoring and connection map need Cilium with Hubble (see
[runtime.md](runtime.md)). New clusters should pick Cilium at install time:

```yaml
# /etc/rancher/rke2/config.yaml on every server, before the first start
cni: cilium
```

## Before you start

- **Downtime.** Plan for the whole cluster, Rancher included, to be
  unreachable for 30 to 60 minutes, longer with many nodes.
- **Backup.** Take an etcd snapshot and copy it off the node:

  ```sh
  rke2 etcd-snapshot save --name pre-cilium
  ls /var/lib/rancher/rke2/server/db/snapshots/
  ```

  Back up persistent volumes that matter with your usual tool (for example
  Longhorn backups or Velero); an etcd snapshot holds no volume data.
- **Secrets you will need.** Vault (or OpenBao) unseal keys, and console
  access to every node in case networking does not come back.
- **One cluster at a time.** Never do this on the cluster that runs the
  Launchpad control plane while other clusters depend on it, unless you accept
  that deploys stop everywhere until it is back.

## Steps

1. **Switch the CNI.** On every server node, set `cni: cilium` in
   `/etc/rancher/rke2/config.yaml` (replace `canal`, or add the line).
2. **Stop RKE2** on every node: `systemctl stop rke2-server` on servers,
   `systemctl stop rke2-agent` on agents. Run `rke2-killall.sh` if pods keep
   running.
3. **Remove Canal's leftovers** on every node. A left-over `flannel.1` VXLAN
   device conflicts with Cilium's own VXLAN tunnel on the same port, and a
   left-over CNI config can be picked before Cilium's:

   ```sh
   ip link delete flannel.1 2>/dev/null
   ip link delete cni0 2>/dev/null
   rm -f /etc/cni/net.d/10-canal.conflist /etc/cni/net.d/calico-kubeconfig
   ```

4. **Start RKE2**: servers first, one at a time, then agents. RKE2 installs
   the `rke2-cilium` chart. Wait for `kubectl -n kube-system get pods -l k8s-app=cilium`
   to be Running on every node.
5. **Unblock Rancher's webhook.** With Rancher installed, its admission
   webhooks need a running Rancher pod to answer, and Rancher's pod cannot get
   an address while the webhooks reject new pods. If pods stay in
   `ContainerCreating` or creation fails with a webhook timeout, delete the
   webhook configurations and the webhook chart's release state so Rancher
   redeploys them cleanly:

   ```sh
   kubectl delete mutatingwebhookconfiguration rancher.cattle.io
   kubectl delete validatingwebhookconfiguration rancher.cattle.io
   kubectl -n cattle-system delete secret -l owner=helm,name=rancher-webhook
   kubectl -n cattle-system delete job -l app=rancher-webhook 2>/dev/null
   ```

   Rancher recreates them once it is running.
6. **Restart every pod** so each gets a Cilium address. Start with
   `kube-system`, then the rest:

   ```sh
   kubectl -n kube-system delete pod --all
   kubectl delete pod -A --all
   ```

7. **Unseal Vault.** It comes back sealed after its pod restarts. Secret
   stores and cert-manager issuers backed by it fail until it is unsealed.
8. **Single-node clusters.** Operators with two replicas and pod
   anti-affinity, or a PodDisruptionBudget that needs two pods, stay
   `Pending`. Scale them to one replica or relax the rule.
9. **Hubble and Tetragon.** Apply `deploy/runtime/rke2-cilium-config.yaml`,
   install Tetragon, wait for its CRD, then apply the policies (see
   [runtime.md](runtime.md) and
   [Tetragon policies applied too early](troubleshooting.md#tetragon-policies-applied-too-early)).
10. **Check.** `cilium status` (or the `cilium` CLI in a Cilium pod), every
    node `Ready`, the Rancher UI loading, and each environment answering on
    its URL. Deploy one environment from Launchpad to confirm GitOps and the
    network policies still work.

## Rollback

If networking does not come back:

1. Stop RKE2 on every node.
2. Set `cni: canal` again in `/etc/rancher/rke2/config.yaml` on every server.
3. Remove Cilium's interfaces and config on every node:

   ```sh
   ip link delete cilium_host 2>/dev/null
   ip link delete cilium_vxlan 2>/dev/null
   rm -f /etc/cni/net.d/05-cilium.conflist
   ```

4. On the first server, restore the snapshot:

   ```sh
   rke2 server --cluster-reset --cluster-reset-restore-path=/var/lib/rancher/rke2/server/db/snapshots/<pre-cilium snapshot>
   ```

5. Start `rke2-server` on the first server, then the other servers (remove
   their `/var/lib/rancher/rke2/server/db` first so they rejoin from the
   restored one), then the agents.
6. Restart every pod as in step 6 above and unseal Vault.
