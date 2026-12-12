package status

import (
	"context"
	"fmt"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// RolloutsGVR is Argo Rollouts' Rollout, which packages/deploy renders in
// place of a Deployment for services with a canary or blue-green rollout.
var RolloutsGVR = schema.GroupVersionResource{Group: "argoproj.io", Version: "v1alpha1", Resource: "rollouts"}

// RolloutState is where a canary or blue-green release stands.
type RolloutState struct {
	Strategy string `json:"strategy"`
	// Phase is Argo Rollouts' phase: Healthy, Progressing, Paused or Degraded.
	Phase   string `json:"phase"`
	Message string `json:"message,omitempty"`
	// Step and Steps count canary steps; Step equals Steps when done.
	Step  int64 `json:"step"`
	Steps int64 `json:"steps"`
	// Weight is the share of traffic (or pods) the new version gets now.
	Weight int64 `json:"weight"`
	// Paused is true while waiting to be promoted.
	Paused  bool `json:"paused"`
	Aborted bool `json:"aborted"`
	// StableImage runs for everyone until the new version is promoted.
	StableImage string `json:"stableImage,omitempty"`
}

// rolloutServices lists the namespace's Rollouts as services. Clusters
// without Argo Rollouts have none.
func (c *Collector) rolloutServices(ctx context.Context, ns string, listPods func() []corev1.Pod) ([]Service, error) {
	if c.Dynamic == nil {
		return nil, nil
	}
	list, err := c.Dynamic.Resource(RolloutsGVR).Namespace(ns).List(ctx, metav1.ListOptions{LabelSelector: ServiceLabel})
	if err != nil {
		if apierrors.IsNotFound(err) || meta.IsNoMatchError(err) || apierrors.IsForbidden(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("listing rollouts in %s: %w", ns, err)
	}
	out := make([]Service, 0, len(list.Items))
	for i := range list.Items {
		svc := rolloutService(&list.Items[i])
		if !svc.Ready {
			sel, _, _ := unstructured.NestedMap(list.Items[i].Object, "spec", "selector")
			var selector metav1.LabelSelector
			if labels, ok := sel["matchLabels"].(map[string]any); ok {
				selector.MatchLabels = map[string]string{}
				for k, v := range labels {
					if s, ok := v.(string); ok {
						selector.MatchLabels[k] = s
					}
				}
			}
			svc.PodProblem = podProblem(podsOf(listPods(), &selector))
		}
		out = append(out, svc)
	}
	return out, nil
}

func rolloutService(obj *unstructured.Unstructured) Service {
	s := Service{Name: obj.GetLabels()[ServiceLabel], DesiredReplicas: 1}
	if n, ok, _ := unstructured.NestedInt64(obj.Object, "spec", "replicas"); ok {
		s.DesiredReplicas = int32(n)
	}
	if containers, ok, _ := unstructured.NestedSlice(obj.Object, "spec", "template", "spec", "containers"); ok && len(containers) > 0 {
		if c, ok := containers[0].(map[string]any); ok {
			s.Image, _ = c["image"].(string)
		}
	}
	ready, _, _ := unstructured.NestedInt64(obj.Object, "status", "readyReplicas")
	s.ReadyReplicas = int32(ready)
	st := &RolloutState{}
	if _, ok, _ := unstructured.NestedMap(obj.Object, "spec", "strategy", "blueGreen"); ok {
		st.Strategy = "blueGreen"
	} else {
		st.Strategy = "canary"
		steps, _, _ := unstructured.NestedSlice(obj.Object, "spec", "strategy", "canary", "steps")
		st.Steps = int64(len(steps))
		st.Step, _, _ = unstructured.NestedInt64(obj.Object, "status", "currentStepIndex")
		st.Weight = canaryWeight(steps, st.Step)
	}
	st.Phase, _, _ = unstructured.NestedString(obj.Object, "status", "phase")
	st.Message, _, _ = unstructured.NestedString(obj.Object, "status", "message")
	st.Aborted, _, _ = unstructured.NestedBool(obj.Object, "status", "abort")
	pauses, _, _ := unstructured.NestedSlice(obj.Object, "status", "pauseConditions")
	specPaused, _, _ := unstructured.NestedBool(obj.Object, "spec", "paused")
	st.Paused = len(pauses) > 0 || specPaused
	stableHash, _, _ := unstructured.NestedString(obj.Object, "status", "stableRS")
	currentHash, _, _ := unstructured.NestedString(obj.Object, "status", "currentPodHash")
	if stableHash != "" && stableHash == currentHash {
		st.Weight = 100
	}
	s.Rollout = st
	s.Ready = st.Phase == "Healthy"
	s.Failed = st.Phase == "Degraded" || st.Aborted
	if s.Failed || st.Paused {
		s.Message = st.Message
	}
	if t := obj.GetCreationTimestamp(); !t.IsZero() && s.Ready {
		since := t.Time.UTC().Truncate(time.Second)
		s.RunningSince = &since
	}
	return s
}

// canaryWeight is the weight of the last setWeight step at or before step.
func canaryWeight(steps []any, step int64) int64 {
	var weight int64
	for i := int64(0); i < step && i < int64(len(steps)); i++ {
		if m, ok := steps[i].(map[string]any); ok {
			if w, ok := m["setWeight"].(int64); ok {
				weight = w
			}
		}
	}
	return weight
}
