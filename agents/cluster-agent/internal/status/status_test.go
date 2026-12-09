package status

import (
	"context"
	"strings"
	"testing"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	lpruntime "github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/runtime"
)

func ptr[T any](v T) *T { return &v }

func ns(name, project, tier string) *corev1.Namespace {
	return &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{ProjectLabel: project, TierLabel: tier}}}
}

func deployment(ns, name string, desired, ready int32, failed bool) *appsv1.Deployment {
	d := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: ns, Labels: map[string]string{ServiceLabel: name}, Generation: 1},
		Spec: appsv1.DeploymentSpec{
			Replicas: ptr(desired),
			Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{Containers: []corev1.Container{{Image: "ghcr.io/example/" + name + "@sha256:abc"}}}},
		},
		Status: appsv1.DeploymentStatus{ObservedGeneration: 1, UpdatedReplicas: desired, ReadyReplicas: ready, UnavailableReplicas: desired - ready},
	}
	if failed {
		d.Status.Conditions = []appsv1.DeploymentCondition{{
			Type: appsv1.DeploymentProgressing, Status: corev1.ConditionFalse, Reason: "ProgressDeadlineExceeded",
			Message: `ReplicaSet "web-1" has timed out progressing.`,
		}}
	}
	return d
}

func cr(apiVersion, kind, ns, name, dep string, status map[string]any) *unstructured.Unstructured {
	u := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": apiVersion, "kind": kind,
		"metadata": map[string]any{"name": name, "namespace": ns, "labels": map[string]any{DependencyLabel: dep}},
	}}
	if status != nil {
		u.Object["status"] = status
	}
	return u
}

// collector builds fake clients. Custom resources are created through their
// real resource names, because the fake cannot guess irregular plurals such
// as "redis".
func collector(objs []runtime.Object, crs ...*unstructured.Unstructured) *Collector {
	dyn := dynfake.NewSimpleDynamicClientWithCustomListKinds(runtime.NewScheme(), listKindsFor())
	for _, obj := range crs {
		if obj.GetKind() == "ExternalSecret" {
			if _, err := dyn.Resource(externalSecretsGVR).Namespace(obj.GetNamespace()).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
				panic(err)
			}
			continue
		}
		for _, ck := range catalogKinds {
			if ck.gvr.GroupVersion().String() == obj.GetAPIVersion() && strings.EqualFold(ck.gvr.Resource, resourceFor(obj.GetKind())) {
				if _, err := dyn.Resource(ck.gvr).Namespace(obj.GetNamespace()).Create(context.Background(), obj, metav1.CreateOptions{}); err != nil {
					panic(err)
				}
			}
		}
	}
	return &Collector{
		Client:  fake.NewClientset(objs...),
		Dynamic: dyn,
		Now:     func() time.Time { return time.Date(2026, 12, 8, 4, 0, 0, 0, time.UTC) },
	}
}

func TestCollectReportsEachEnvironment(t *testing.T) {
	c := collector(
		[]runtime.Object{
			ns("shop-dev", "shop", "dev"),
			ns("shop-prod", "shop", "prod"),
			&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "kube-system"}},
			deployment("shop-dev", "web", 1, 1, false),
			&networkingv1.Ingress{
				ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "shop-dev", Labels: map[string]string{ServiceLabel: "web"}},
				Spec: networkingv1.IngressSpec{
					TLS:   []networkingv1.IngressTLS{{Hosts: []string{"web-shop-dev.apps.example.internal"}}},
					Rules: []networkingv1.IngressRule{{Host: "web-shop-dev.apps.example.internal"}},
				},
			},
			deployment("shop-prod", "web", 3, 1, true),
			&appsv1.StatefulSet{
				ObjectMeta: metav1.ObjectMeta{Name: "cache", Namespace: "shop-dev"},
				Spec:       appsv1.StatefulSetSpec{Replicas: ptr(int32(1))},
				Status:     appsv1.StatefulSetStatus{ReadyReplicas: 1},
			},
		},
		cr("postgresql.cnpg.io/v1", "Cluster", "shop-dev", "db", "db", map[string]any{
			"phase":      "Cluster in healthy state",
			"conditions": []any{map[string]any{"type": "Ready", "status": "True"}},
		}),
		cr("redis.redis.opstreelabs.in/v1beta2", "Redis", "shop-dev", "cache", "cache", nil),
		cr("minio.min.io/v2", "Tenant", "shop-dev", "objects", "uploads.media", map[string]any{
			"healthStatus": "green", "currentState": "Initialized",
		}),
		cr("external-secrets.io/v1", "ExternalSecret", "shop-prod", "stripe", "", map[string]any{
			"conditions": []any{map[string]any{"type": "Ready", "status": "False", "reason": "SecretSyncedError", "message": "could not get secret data from provider: key shop/prod/stripe not found"}},
		}),
	)
	report, err := c.Collect(context.Background(), "rke2-dev", "v0.1.0")
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Environments) != 2 {
		t.Fatalf("want 2 environments, got %d", len(report.Environments))
	}
	if s := report.Environments[1].Secrets; len(s) != 1 || s[0].Ready || s[0].Reason != "SecretSyncedError" {
		t.Fatalf("prod secrets = %+v", s)
	}
	dev := report.Environments[0]
	if dev.Namespace != "shop-dev" || dev.Phase != PhaseReady {
		t.Fatalf("dev = %+v", dev)
	}
	if got := dev.URLs["web"]; got != "https://web-shop-dev.apps.example.internal/" {
		t.Fatalf("url %q", got)
	}
	var names []string
	for _, d := range dev.Dependencies {
		names = append(names, d.Kind+":"+d.Name)
		if !d.Ready {
			t.Errorf("dependency %s not ready: %s", d.Name, d.Message)
		}
	}
	if got := len(names); got != 4 {
		t.Fatalf("dependencies %v", names)
	}
	prod := report.Environments[1]
	if prod.Phase != PhaseDegraded || !prod.Services[0].Failed || prod.Services[0].Message == "" {
		t.Fatalf("prod = %+v", prod)
	}
}

func TestPhaseProgressingWhileWaiting(t *testing.T) {
	c := collector(
		[]runtime.Object{ns("shop-test", "shop", "test"), deployment("shop-test", "web", 2, 1, false)},
		cr("postgresql.cnpg.io/v1", "Cluster", "shop-test", "db", "db", map[string]any{"phase": "Setting up primary"}),
	)
	report, err := c.Collect(context.Background(), "c", "v")
	if err != nil {
		t.Fatal(err)
	}
	if p := report.Environments[0].Phase; p != PhaseProgressing {
		t.Fatalf("phase %s", p)
	}
}

func TestRunningSinceAndSignals(t *testing.T) {
	d := deployment("shop-stage", "web", 1, 1, false)
	d.UID = "dep-uid"
	d.Annotations = map[string]string{revisionAnnotation: "3"}
	created := time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)
	rs := func(name, rev string, at time.Time, owner bool) *appsv1.ReplicaSet {
		r := &appsv1.ReplicaSet{ObjectMeta: metav1.ObjectMeta{
			Name: name, Namespace: "shop-stage", Labels: map[string]string{ServiceLabel: "web"},
			Annotations:       map[string]string{revisionAnnotation: rev},
			CreationTimestamp: metav1.NewTime(at),
		}}
		if owner {
			r.OwnerReferences = []metav1.OwnerReference{{APIVersion: "apps/v1", Kind: "Deployment", Name: "web", UID: "dep-uid", Controller: ptr(true)}}
		}
		return r
	}
	c := collector([]runtime.Object{
		ns("shop-stage", "shop", "stage"), d,
		rs("web-old", "2", created.Add(-48*time.Hour), true),
		rs("web-new", "3", created, true),
		rs("web-stray", "3", created.Add(-time.Hour), false),
	})
	var asked []string
	c.Signals = func(_ context.Context, _ time.Time, namespaces []string) map[string]lpruntime.EnvSignals {
		asked = namespaces
		return map[string]lpruntime.EnvSignals{"shop-stage": {Traffic: &lpruntime.Traffic{Source: "hubble"}}}
	}
	report, err := c.Collect(context.Background(), "c", "v")
	if err != nil {
		t.Fatal(err)
	}
	env := report.Environments[0]
	if got := env.Services[0].RunningSince; got == nil || !got.Equal(created) {
		t.Fatalf("runningSince %v", got)
	}
	if env.Traffic == nil || env.Traffic.Source != "hubble" || env.Runtime != nil {
		t.Fatalf("signals %+v %+v", env.Traffic, env.Runtime)
	}
	if len(asked) != 1 || asked[0] != "shop-stage" {
		t.Fatalf("asked %v", asked)
	}
}

func TestReportsWithoutReplicaSetAccess(t *testing.T) {
	c := collector([]runtime.Object{ns("shop-dev", "shop", "dev"), deployment("shop-dev", "web", 1, 1, false)})
	c.Client.(*fake.Clientset).PrependReactor("list", "replicasets", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, apierrors.NewForbidden(schema.GroupResource{Group: "apps", Resource: "replicasets"}, "", nil)
	})
	report, err := c.Collect(context.Background(), "c", "v")
	if err != nil {
		t.Fatal(err)
	}
	if s := report.Environments[0].Services[0]; s.RunningSince != nil || !s.Ready {
		t.Fatalf("service %+v", s)
	}
}
