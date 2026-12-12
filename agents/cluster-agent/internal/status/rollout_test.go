package status

import (
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

func rolloutObj(strategy map[string]any, status map[string]any) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "argoproj.io/v1alpha1",
		"kind":       "Rollout",
		"metadata":   map[string]any{"name": "web", "labels": map[string]any{ServiceLabel: "web"}},
		"spec": map[string]any{
			"replicas": int64(3),
			"strategy": strategy,
			"template": map[string]any{"spec": map[string]any{"containers": []any{
				map[string]any{"name": "web", "image": "ghcr.io/example/web:1.2.0"},
			}}},
		},
		"status": status,
	}}
}

func TestRolloutServicePausedCanary(t *testing.T) {
	obj := rolloutObj(map[string]any{"canary": map[string]any{"steps": []any{
		map[string]any{"setWeight": int64(20)},
		map[string]any{"pause": map[string]any{}},
		map[string]any{"setWeight": int64(50)},
		map[string]any{"pause": map[string]any{"duration": "5m"}},
	}}}, map[string]any{
		"phase":            "Paused",
		"message":          "CanaryPauseStep",
		"currentStepIndex": int64(1),
		"readyReplicas":    int64(3),
		"pauseConditions":  []any{map[string]any{"reason": "CanaryPauseStep"}},
		"stableRS":         "aaa",
		"currentPodHash":   "bbb",
	})
	s := rolloutService(obj)
	if s.Name != "web" || s.DesiredReplicas != 3 || s.Image != "ghcr.io/example/web:1.2.0" {
		t.Fatalf("service fields: %+v", s)
	}
	r := s.Rollout
	if r == nil || r.Strategy != "canary" || r.Step != 1 || r.Steps != 4 || r.Weight != 20 || !r.Paused {
		t.Fatalf("rollout state: %+v", r)
	}
	if s.Ready || s.Failed || s.Message != "CanaryPauseStep" {
		t.Fatalf("ready/failed/message: %+v", s)
	}
}

func TestRolloutServiceHealthyAndAborted(t *testing.T) {
	healthy := rolloutService(rolloutObj(
		map[string]any{"blueGreen": map[string]any{"activeService": "web"}},
		map[string]any{"phase": "Healthy", "stableRS": "aaa", "currentPodHash": "aaa"},
	))
	if !healthy.Ready || healthy.Rollout.Strategy != "blueGreen" || healthy.Rollout.Weight != 100 {
		t.Fatalf("healthy: %+v %+v", healthy, healthy.Rollout)
	}
	aborted := rolloutService(rolloutObj(
		map[string]any{"canary": map[string]any{}},
		map[string]any{"phase": "Degraded", "abort": true, "message": "RolloutAborted"},
	))
	if !aborted.Failed || !aborted.Rollout.Aborted || aborted.Message != "RolloutAborted" {
		t.Fatalf("aborted: %+v %+v", aborted, aborted.Rollout)
	}
}
