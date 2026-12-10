package capacity

import (
	"context"
	"strings"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	storagev1 "k8s.io/api/storage/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/version"
	fakediscovery "k8s.io/client-go/discovery/fake"
	dynfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
)

func q(s string) resource.Quantity { return resource.MustParse(s) }

func node(name, pool string, ready, schedulable bool, cpu, mem string) *corev1.Node {
	status := corev1.ConditionTrue
	if !ready {
		status = corev1.ConditionFalse
	}
	return &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{"node.kubernetes.io/pool": pool}},
		Spec:       corev1.NodeSpec{Unschedulable: !schedulable},
		Status: corev1.NodeStatus{
			Capacity:    corev1.ResourceList{"cpu": q(cpu), "memory": q(mem), "pods": q("110"), "hugepages-2Mi": q("0")},
			Allocatable: corev1.ResourceList{"cpu": q(cpu), "memory": q(mem), "pods": q("110")},
			Conditions:  []corev1.NodeCondition{{Type: corev1.NodeReady, Status: status}},
			NodeInfo:    corev1.NodeSystemInfo{KubeletVersion: "v1.35.1+rke2r1"},
		},
	}
}

func pod(ns, name, nodeName, cpu, mem string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
		Spec: corev1.PodSpec{NodeName: nodeName, Containers: []corev1.Container{{
			Name:      "app",
			Resources: corev1.ResourceRequirements{Requests: corev1.ResourceList{"cpu": q(cpu), "memory": q(mem)}, Limits: corev1.ResourceList{"cpu": q(cpu), "memory": q(mem)}},
		}}},
		Status: corev1.PodStatus{Phase: corev1.PodRunning},
	}
}

func pending(ns, name, msg string) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns},
		Status: corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{{
			Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: corev1.PodReasonUnschedulable, Message: msg,
		}}},
	}
}

func launchpadNS(name, tier string, asleep bool) *corev1.Namespace {
	n := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{ProjectLabel: "shop", TierLabel: tier}}}
	if asleep {
		n.Annotations = map[string]string{HibernatedAnnotation: "true"}
	}
	return n
}

func quota(ns, cpu, mem string) *corev1.ResourceQuota {
	return &corev1.ResourceQuota{
		ObjectMeta: metav1.ObjectMeta{Name: "launchpad-quota", Namespace: ns},
		Spec: corev1.ResourceQuotaSpec{Hard: corev1.ResourceList{
			"requests.cpu": q(cpu), "limits.cpu": q(cpu), "requests.memory": q(mem), "pods": q("30"), "services.nodeports": q("0"),
		}},
	}
}

func nodeMetrics(name, cpu, mem string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "metrics.k8s.io/v1beta1", "kind": "NodeMetrics",
		"metadata": map[string]any{"name": name},
		"usage":    map[string]any{"cpu": cpu, "memory": mem},
	}}
}

// dyn builds a fake dynamic client. Objects are created through their real
// resource, because the fake cannot guess plurals such as NodeMetrics -> nodes.
func dyn(objects ...*unstructured.Unstructured) *dynfake.FakeDynamicClient {
	c := dynfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), map[schema.GroupVersionResource]string{
		nodeMetricsGVR:    "NodeMetricsList",
		longhornNodeGVR:   "NodeList",
		certificateGVR:    "CertificateList",
		externalSecretGVR: "ExternalSecretList",
		gitRepoGVR:        "GitRepoList",
	})
	for _, o := range objects {
		gvr := map[string]schema.GroupVersionResource{
			"NodeMetrics": nodeMetricsGVR, "Node": longhornNodeGVR, "Certificate": certificateGVR, "ExternalSecret": externalSecretGVR, "GitRepo": gitRepoGVR,
		}[o.GetKind()]
		if _, err := c.Resource(gvr).Namespace(o.GetNamespace()).Create(context.Background(), o, metav1.CreateOptions{}); err != nil {
			panic(err)
		}
	}
	return c
}

func TestCollectSumsNodesPoolsAndQuota(t *testing.T) {
	client := fake.NewSimpleClientset(
		node("w1", "workers", true, true, "4", "16Gi"),
		node("w2", "workers", true, true, "8", "32Gi"),
		node("w3", "workers", true, false, "4", "16Gi"), // cordoned
		node("g1", "gpu", false, true, "4", "16Gi"),     // NotReady
		pod("shop-dev", "web-1", "w1", "500m", "1Gi"),
		pod("shop-dev", "web-2", "w2", "1", "2Gi"),
		pending("shop-dev", "web-3", "0/4 nodes are available: 2 Insufficient cpu, 2 node(s) had untolerated taint."),
		pending("other", "x", "0/4 nodes are available: pod has unbound immediate PersistentVolumeClaims."),
		launchpadNS("shop-dev", "dev", false),
		launchpadNS("shop-test", "test", true),
		quota("shop-dev", "4", "8Gi"),
		quota("shop-test", "4", "8Gi"),
	)
	c := &Collector{Client: client, Dynamic: dyn(nodeMetrics("w1", "250m", "2Gi"), nodeMetrics("w2", "1500m", "4Gi")), Now: func() time.Time { return time.Unix(0, 0) }}
	got, err := c.Collect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got.Source != SourceMetricsServer {
		t.Errorf("source = %s", got.Source)
	}
	if len(got.Pools) != 2 || got.Pools[0].Name != "gpu" || got.Pools[1].Name != "workers" {
		t.Fatalf("pools = %+v", got.Pools)
	}
	workers := got.Pools[1]
	if workers.Nodes != 3 || workers.ReadyNodes != 3 || workers.CordonedNodes != 1 {
		t.Errorf("workers counts = %+v", workers)
	}
	cpu := workers.Resources["cpu"]
	if cpu.Capacity != 16000 || cpu.Allocatable != 12000 || cpu.Requested != 1500 || cpu.Used == nil || *cpu.Used != 1750 {
		t.Errorf("workers cpu = %+v used=%v", cpu, cpu.Used)
	}
	if workers.LargestNode["cpu"] != 8000 {
		t.Errorf("largest node = %v", workers.LargestNode)
	}
	if _, ok := workers.Resources["hugepages-2Mi"]; ok {
		t.Error("hugepages should not be tracked")
	}
	if got.Pools[0].Resources["cpu"].Allocatable != 0 {
		t.Error("a NotReady node adds no allocatable")
	}
	if got.Pending.Total != 2 || got.Pending.ByReason["insufficient-cpu"] != 1 || got.Pending.ByReason["pvc-unbound"] != 1 || got.Pending.ByNamespace["shop-dev"] != 1 {
		t.Errorf("pending = %+v", got.Pending)
	}
	if len(got.Quota) != 2 {
		t.Fatalf("quota = %+v", got.Quota)
	}
	dev, test := got.Quota[0], got.Quota[1]
	if dev.Tier != "dev" || dev.Environments != 1 || dev.Hard["cpu"] != 4000 || dev.Hard["memory"] != 8<<30 || dev.Hard["pods"] != 30 {
		t.Errorf("dev quota = %+v", dev)
	}
	if _, ok := dev.Hard["services.nodeports"]; ok {
		t.Error("only request quotas are summed")
	}
	if test.Asleep != 1 || test.Environments != 0 || len(test.Hard) != 0 {
		t.Errorf("asleep test quota = %+v", test)
	}
}

func TestCollectWithoutMetricsServer(t *testing.T) {
	client := fake.NewSimpleClientset(node("w1", "", true, true, "2", "4Gi"))
	got, err := (&Collector{Client: client, Dynamic: dyn()}).Collect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got.Source != SourceRequestsOnly || got.Pools[0].Name != "default" || got.Totals["cpu"].Used != nil {
		t.Errorf("got %+v", got)
	}
	if len(got.Warnings) == 0 || !strings.Contains(got.Warnings[0], "metrics.k8s.io") {
		t.Errorf("warnings = %v", got.Warnings)
	}
}

func TestPoolLabels(t *testing.T) {
	labels := map[string]string{"node-role.kubernetes.io/worker": "true", "node-role.kubernetes.io/etcd": "true"}
	if got := poolOf(labels, DefaultPoolLabels); got != "etcd+worker" {
		t.Errorf("got %s", got)
	}
	if got := poolOf(map[string]string{"rke.cattle.io/machine-pool": "gpu"}, []string{"rke.cattle.io/machine-pool"}); got != "gpu" {
		t.Errorf("got %s", got)
	}
}

func TestPendingReason(t *testing.T) {
	for msg, want := range map[string]string{
		"0/3 nodes are available: 3 Insufficient memory.":                               "insufficient-memory",
		"0/3 nodes are available: 3 Insufficient nvidia.com/gpu.":                       "insufficient-nvidia.com/gpu",
		"0/3 nodes are available: 3 node(s) didn't match Pod's node affinity/selector.": "node-affinity",
		"0/3 nodes are available: 3 Too many pods.":                                     "insufficient-pods",
		"something else": "other",
	} {
		if got := PendingReason(msg); got != want {
			t.Errorf("%q: got %s, want %s", msg, got, want)
		}
	}
}

func TestStorageClasses(t *testing.T) {
	local := "local-path"
	client := fake.NewSimpleClientset(
		node("w1", "", true, true, "2", "4Gi"),
		&storagev1.StorageClass{ObjectMeta: metav1.ObjectMeta{Name: "longhorn", Annotations: map[string]string{defaultClassAnnotation: "true"}}, Provisioner: LonghornProvisioner},
		&storagev1.StorageClass{ObjectMeta: metav1.ObjectMeta{Name: local}, Provisioner: "rancher.io/local-path"},
		&corev1.PersistentVolumeClaim{
			ObjectMeta: metav1.ObjectMeta{Name: "data", Namespace: "shop-dev"},
			Spec:       corev1.PersistentVolumeClaimSpec{Resources: corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{"storage": q("10Gi")}}},
			Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimBound, Capacity: corev1.ResourceList{"storage": q("10Gi")}},
		},
		&corev1.PersistentVolumeClaim{
			ObjectMeta: metav1.ObjectMeta{Name: "cache", Namespace: "shop-dev"},
			Spec:       corev1.PersistentVolumeClaimSpec{StorageClassName: &local, Resources: corev1.VolumeResourceRequirements{Requests: corev1.ResourceList{"storage": q("5Gi")}}},
			Status:     corev1.PersistentVolumeClaimStatus{Phase: corev1.ClaimPending},
		},
	)
	lh := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "longhorn.io/v1beta2", "kind": "Node",
		"metadata": map[string]any{"name": "w1", "namespace": "longhorn-system"},
		"spec":     map[string]any{"disks": map[string]any{"d1": map[string]any{"allowScheduling": true, "storageReserved": int64(10 << 30)}}},
		"status":   map[string]any{"diskStatus": map[string]any{"d1": map[string]any{"storageMaximum": int64(100 << 30), "storageAvailable": int64(60 << 30)}}},
	}}
	prom := fakeProm{"sum by (namespace, persistentvolumeclaim) (kubelet_volume_stats_used_bytes)": {
		{Labels: map[string]string{"namespace": "shop-dev", "persistentvolumeclaim": "data"}, Value: 4 << 30},
	}}
	got, err := (&Collector{Client: client, Dynamic: dyn(lh), Prometheus: prom}).Collect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(got.StorageClasses) != 2 {
		t.Fatalf("classes = %+v", got.StorageClasses)
	}
	l, lp := got.StorageClasses[1], got.StorageClasses[0]
	if l.Name != "longhorn" || !l.Default || l.Claims != 1 || l.Requested != 10<<30 || l.Bound != 10<<30 {
		t.Errorf("longhorn = %+v", l)
	}
	if l.BackendCapacity == nil || *l.BackendCapacity != 90<<30 || *l.Available != 50<<30 || l.BackendSource != "longhorn" {
		t.Errorf("longhorn backend = %+v", l)
	}
	if l.Used == nil || *l.Used != 4<<30 || got.Source != SourcePrometheus {
		t.Errorf("used = %v source = %s", l.Used, got.Source)
	}
	if lp.PendingClaims != 1 || lp.Available != nil {
		t.Errorf("local-path = %+v", lp)
	}
}

type fakeProm map[string][]Sample

func (f fakeProm) Vector(_ context.Context, query string) ([]Sample, error) { return f[query], nil }

func TestComponents(t *testing.T) {
	replicas := int32(1)
	client := fake.NewSimpleClientset(
		&networkingv1.IngressClass{
			ObjectMeta: metav1.ObjectMeta{Name: "traefik", Annotations: map[string]string{"ingressclass.kubernetes.io/is-default-class": "true"}},
			Spec:       networkingv1.IngressClassSpec{Controller: "traefik.io/ingress-controller"},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "cert-manager", Namespace: "cert-manager"},
			Spec:       appsv1.DeploymentSpec{Replicas: &replicas, Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Image: "quay.io/jetstack/cert-manager-controller:v1.19.2@sha256:abc"}}}}},
			Status:     appsv1.DeploymentStatus{AvailableReplicas: 1},
		},
		&appsv1.DaemonSet{
			ObjectMeta: metav1.ObjectMeta{Name: "cilium", Namespace: "kube-system"},
			Spec:       appsv1.DaemonSetSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Image: "rancher/mirrored-cilium-cilium:v1.18.4"}}}}},
			Status:     appsv1.DaemonSetStatus{DesiredNumberScheduled: 3, NumberReady: 2},
		},
		&appsv1.Deployment{
			ObjectMeta: metav1.ObjectMeta{Name: "fleet-agent", Namespace: "cattle-fleet-local-system"},
			Spec:       appsv1.DeploymentSpec{Replicas: &replicas},
			Status:     appsv1.DeploymentStatus{AvailableReplicas: 1},
		},
		&storagev1.CSIDriver{ObjectMeta: metav1.ObjectMeta{Name: LonghornProvisioner}},
		launchpadNS("shop-dev", "dev", false),
	)
	client.Discovery().(*fakediscovery.FakeDiscovery).FakedServerVersion = &version.Info{GitVersion: "v1.35.1+rke2r1"}
	client.Discovery().(*fakediscovery.FakeDiscovery).Resources = []*metav1.APIResourceList{
		{GroupVersion: "v1"},
		{GroupVersion: "apps/v1"},
		{GroupVersion: "postgresql.cnpg.io/v1"},
	}
	expiring := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "cert-manager.io/v1", "kind": "Certificate",
		"metadata": map[string]any{"name": "web-tls", "namespace": "shop-dev"},
		"status": map[string]any{
			"notAfter":   "1970-01-05T00:00:00Z",
			"conditions": []any{map[string]any{"type": "Ready", "status": "True"}},
		},
	}}
	root := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "fleet.cattle.io/v1alpha1", "kind": "GitRepo",
		"metadata": map[string]any{"name": "launchpad-environments", "namespace": "fleet-local"},
		"spec":     map[string]any{"repo": "https://github.com/example-org/deployments.git", "branch": "main", "paths": []any{"fleet/gitrepos"}},
		"status":   map[string]any{"commit": "abc1234", "conditions": []any{map[string]any{"type": "Ready", "status": "False", "message": "authentication required"}}},
	}}
	c := &Collector{Client: client, Dynamic: dyn(expiring, root), Now: func() time.Time { return time.Unix(0, 0) }}
	probes, err := ParseProbeOverrides("opencost=monitoring/opencost", DefaultProbes)
	if err != nil {
		t.Fatal(err)
	}
	h, err := c.Components(context.Background(), probes, []string{LonghornProvisioner, "nfs.csi.k8s.io", "rancher.io/local-path"})
	if err != nil {
		t.Fatal(err)
	}
	if h.KubernetesVersion != "v1.35.1+rke2r1" || h.Distribution != "rke2" {
		t.Errorf("version = %s %s", h.KubernetesVersion, h.Distribution)
	}
	by := map[string]Component{}
	for _, c := range h.Components {
		by[c.Name] = c
	}
	if cm := by["cert-manager"]; !cm.Installed || cm.Ready || cm.Version != "v1.19.2" || !strings.Contains(cm.Message, "expiring within 14 days: shop-dev/web-tls") {
		t.Errorf("cert-manager = %+v", cm)
	}
	if ci := by["cilium"]; ci.Ready || ci.Message != "2 of 3 pods ready" || ci.Version != "v1.18.4" {
		t.Errorf("cilium = %+v", ci)
	}
	if fl := by["fleet-agent"]; !fl.Ready || fl.Namespace != "cattle-fleet-local-system" {
		t.Errorf("fleet = %+v", fl)
	}
	if by["tetragon"].Installed {
		t.Error("tetragon is not installed")
	}
	if !by["csi:"+LonghornProvisioner].Ready || by["csi:nfs.csi.k8s.io"].Ready {
		t.Errorf("csi = %+v %+v", by["csi:"+LonghornProvisioner], by["csi:nfs.csi.k8s.io"])
	}
	if _, ok := by["csi:rancher.io/local-path"]; ok {
		t.Error("local-path is not a CSI driver")
	}
	if len(h.GitRepos) != 1 || h.GitRepos[0].Repo != "https://github.com/example-org/deployments.git" || h.GitRepos[0].Paths[0] != "fleet/gitrepos" || h.GitRepos[0].Ready || h.GitRepos[0].Message != "authentication required" || h.GitRepos[0].Commit != "abc1234" {
		t.Errorf("gitRepos = %+v", h.GitRepos)
	}
	if len(h.IngressClasses) != 1 || h.IngressClasses[0] != (IngressClass{Name: "traefik", Controller: "traefik.io/ingress-controller", Default: true}) {
		t.Errorf("ingressClasses = %+v", h.IngressClasses)
	}
	if strings.Join(h.APIs, ",") != "apps/v1,postgresql.cnpg.io/v1,v1" {
		t.Errorf("apis = %v", h.APIs)
	}
	if _, err := ParseProbeOverrides("bad", DefaultProbes); err == nil {
		t.Error("want an error")
	}
}

func TestImageVersionPrefersTheComponentContainer(t *testing.T) {
	tetragon := []corev1.Container{
		{Name: "export-stdout", Image: "quay.io/cilium/hubble-export-stdout:v1.1.0"},
		{Name: "tetragon", Image: "quay.io/cilium/tetragon:v1.8.0@sha256:" + strings.Repeat("a", 64)},
	}
	if got := imageVersion(tetragon, "tetragon", "tetragon"); got != "v1.8.0" {
		t.Fatalf("tetragon version = %q, want v1.8.0", got)
	}
	cilium := []corev1.Container{{Name: "cilium-agent", Image: "quay.io/cilium/cilium:v1.18.4"}}
	if got := imageVersion(cilium, "cilium", "cilium"); got != "v1.18.4" {
		t.Fatalf("cilium version = %q", got)
	}
	byImage := []corev1.Container{{Name: "sidecar", Image: "busybox:1.37"}, {Name: "controller", Image: "registry.example.com:5000/opencost/opencost:1.121.0"}}
	if got := imageVersion(byImage, "opencost"); got != "1.121.0" {
		t.Fatalf("opencost version = %q", got)
	}
	if got := imageVersion([]corev1.Container{{Name: "x", Image: "repo/thing"}}, "y"); got != "" {
		t.Fatalf("untagged version = %q", got)
	}
}
