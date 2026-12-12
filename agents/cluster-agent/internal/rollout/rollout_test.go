package rollout

import (
	"context"
	"encoding/json"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	dynfake "k8s.io/client-go/dynamic/fake"
	"k8s.io/client-go/kubernetes/fake"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/status"
)

func rolloutObj(ns string) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1",
		"kind":       "Rollout",
		"metadata":   map[string]any{"name": "web", "namespace": ns, "labels": map[string]any{status.ServiceLabel: "web"}},
		"spec":       map[string]any{"paused": true},
		"status":     map[string]any{"pauseConditions": []any{map[string]any{"reason": "CanaryPauseStep"}}},
	}}
}

func setup(t *testing.T, nsLabels map[string]string) (*Controller, *dynfake.FakeDynamicClient) {
	t.Helper()
	client := fake.NewClientset(&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "shop-prod", Labels: nsLabels}})
	scheme := runtime.NewScheme()
	dyn := dynfake.NewSimpleDynamicClientWithCustomListKinds(scheme, map[schema.GroupVersionResource]string{status.RolloutsGVR: "RolloutList"}, rolloutObj("shop-prod"))
	return &Controller{Client: client, Dynamic: dyn}, dyn
}

func handle(t *testing.T, c *Controller, req Request) error {
	t.Helper()
	raw, _ := json.Marshal(req)
	_, err := c.Handle(context.Background(), raw)
	return err
}

func TestPromoteClearsThePause(t *testing.T) {
	c, dyn := setup(t, map[string]string{status.ProjectLabel: "shop"})
	if err := handle(t, c, Request{Namespace: "shop-prod", Service: "web", Action: "promote"}); err != nil {
		t.Fatal(err)
	}
	got, _ := dyn.Resource(status.RolloutsGVR).Namespace("shop-prod").Get(context.Background(), "web", metav1.GetOptions{})
	if paused, _, _ := unstructured.NestedBool(got.Object, "spec", "paused"); paused {
		t.Fatal("still paused")
	}
	if conds, found, _ := unstructured.NestedSlice(got.Object, "status", "pauseConditions"); found && len(conds) > 0 {
		t.Fatalf("pause conditions left: %v", conds)
	}
}

func TestAbortSetsStatus(t *testing.T) {
	c, dyn := setup(t, map[string]string{status.ProjectLabel: "shop"})
	if err := handle(t, c, Request{Namespace: "shop-prod", Service: "web", Action: "abort"}); err != nil {
		t.Fatal(err)
	}
	got, _ := dyn.Resource(status.RolloutsGVR).Namespace("shop-prod").Get(context.Background(), "web", metav1.GetOptions{})
	if abort, _, _ := unstructured.NestedBool(got.Object, "status", "abort"); !abort {
		t.Fatal("abort not set")
	}
}

func TestRefusesNamespacesLaunchpadDoesNotManage(t *testing.T) {
	c, _ := setup(t, nil)
	if err := handle(t, c, Request{Namespace: "shop-prod", Service: "web", Action: "promote"}); err == nil {
		t.Fatal("expected a refusal")
	}
	c, _ = setup(t, map[string]string{status.ProjectLabel: "shop"})
	if err := handle(t, c, Request{Namespace: "shop-prod", Service: "web", Action: "delete"}); err == nil {
		t.Fatal("expected unknown action")
	}
}
