package status

import (
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func pod(name string, status corev1.PodStatus) corev1.Pod {
	return corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{"app": "api"}}, Status: status}
}

func TestPodProblem(t *testing.T) {
	cases := map[string]struct {
		pods []corev1.Pod
		want string
	}{
		"unschedulable": {
			[]corev1.Pod{pod("api-1", corev1.PodStatus{Phase: corev1.PodPending, Conditions: []corev1.PodCondition{{Type: corev1.PodScheduled, Status: corev1.ConditionFalse, Reason: "Unschedulable", Message: "0/3 nodes are available: 3 Insufficient memory."}}})},
			"pod cannot be scheduled (Unschedulable): 0/3 nodes are available: 3 Insufficient memory.",
		},
		"image pull": {
			[]corev1.Pod{pod("api-1", corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{Name: "api", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ImagePullBackOff", Message: "Back-off pulling image \"x\""}}}}})},
			`container api: ImagePullBackOff: Back-off pulling image "x"`,
		},
		"crash loop": {
			[]corev1.Pod{pod("api-1", corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{
				Name: "api", RestartCount: 4,
				State:                corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
				LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "Error", ExitCode: 1}},
			}}})},
			"container api: CrashLoopBackOff, last exit Error (code 1) after 4 restarts",
		},
		"not ready": {
			[]corev1.Pod{pod("api-1", corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{Name: "api", State: corev1.ContainerState{Running: &corev1.ContainerStateRunning{}}}}})},
			"container api: running but not ready; its health check is failing",
		},
		"creating is not a problem": {
			[]corev1.Pod{pod("api-1", corev1.PodStatus{ContainerStatuses: []corev1.ContainerStatus{{Name: "api", State: corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "ContainerCreating"}}}}})},
			"",
		},
	}
	for name, tc := range cases {
		if got := podProblem(tc.pods); got != tc.want {
			t.Errorf("%s: got %q, want %q", name, got, tc.want)
		}
	}
	two := []corev1.Pod{cases["image pull"].pods[0], cases["image pull"].pods[0]}
	if got := podProblem(two); strings.Count(got, "ImagePullBackOff") != 1 {
		t.Errorf("repeats are merged, got %q", got)
	}
	matched := podsOf(append(two, corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "web-1", Labels: map[string]string{"app": "web"}}}), &metav1.LabelSelector{MatchLabels: map[string]string{"app": "api"}})
	if len(matched) != 2 {
		t.Errorf("podsOf matched %d", len(matched))
	}
	if got := podsNamed([]corev1.Pod{{ObjectMeta: metav1.ObjectMeta{Name: "cache-0"}}, {ObjectMeta: metav1.ObjectMeta{Name: "cache2-0"}}}, "cache"); len(got) != 1 {
		t.Errorf("podsNamed got %d", len(got))
	}
}
