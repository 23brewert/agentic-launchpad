package status

import (
	"fmt"
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
)

// maxReason keeps a pod problem short enough for a report and an agent's context.
const maxReason = 300

// podProblem says why pods are not ready, in the words Kubernetes uses:
// unschedulable, an image pull or config error, a crash loop, an OOM kill, or
// a failing readiness probe. Empty when every pod is ready or none exist.
func podProblem(pods []corev1.Pod) string {
	var problems []string
	seen := map[string]bool{}
	add := func(p string) {
		if p != "" && !seen[p] {
			seen[p] = true
			problems = append(problems, p)
		}
	}
	for i := range pods {
		add(onePodProblem(&pods[i]))
	}
	sort.Strings(problems)
	out := strings.Join(problems, "; ")
	if len(out) > maxReason {
		out = out[:maxReason-3] + "..."
	}
	return out
}

func onePodProblem(pod *corev1.Pod) string {
	if pod.DeletionTimestamp != nil || pod.Status.Phase == corev1.PodSucceeded {
		return ""
	}
	for _, cond := range pod.Status.Conditions {
		if cond.Type == corev1.PodScheduled && cond.Status == corev1.ConditionFalse {
			return fmt.Sprintf("pod cannot be scheduled (%s): %s", cond.Reason, firstLine(cond.Message))
		}
	}
	statuses := append(append([]corev1.ContainerStatus{}, pod.Status.InitContainerStatuses...), pod.Status.ContainerStatuses...)
	for _, cs := range statuses {
		if w := cs.State.Waiting; w != nil && w.Reason != "" && w.Reason != "ContainerCreating" && w.Reason != "PodInitializing" {
			msg := fmt.Sprintf("container %s: %s", cs.Name, w.Reason)
			if last := cs.LastTerminationState.Terminated; last != nil && w.Reason == "CrashLoopBackOff" {
				msg += fmt.Sprintf(", last exit %s (code %d) after %d restarts", last.Reason, last.ExitCode, cs.RestartCount)
			} else if w.Message != "" {
				msg += ": " + firstLine(w.Message)
			}
			return msg
		}
	}
	for _, cs := range pod.Status.ContainerStatuses {
		if cs.State.Running != nil && !cs.Ready {
			if last := cs.LastTerminationState.Terminated; last != nil && last.Reason == "OOMKilled" {
				return fmt.Sprintf("container %s: restarted after OOMKilled; raise resources.memory", cs.Name)
			}
			return fmt.Sprintf("container %s: running but not ready; its health check is failing", cs.Name)
		}
	}
	return ""
}

func firstLine(s string) string {
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		return s[:i]
	}
	return s
}

// podsOf returns the pods a Deployment's selector matches.
func podsOf(pods []corev1.Pod, selector *metav1.LabelSelector) []corev1.Pod {
	if selector == nil {
		return nil
	}
	sel, err := metav1.LabelSelectorAsSelector(selector)
	if err != nil || sel.Empty() {
		return nil
	}
	var out []corev1.Pod
	for i := range pods {
		if sel.Matches(labels.Set(pods[i].Labels)) {
			out = append(out, pods[i])
		}
	}
	return out
}

// podsNamed returns the pods an operator created for an object, named after it.
func podsNamed(pods []corev1.Pod, name string) []corev1.Pod {
	var out []corev1.Pod
	for i := range pods {
		if strings.HasPrefix(pods[i].Name, name+"-") {
			out = append(out, pods[i])
		}
	}
	return out
}
