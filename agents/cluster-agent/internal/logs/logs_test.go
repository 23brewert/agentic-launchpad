package logs

import (
	"context"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func namespace(name string, managed bool) *corev1.Namespace {
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: map[string]string{}}}
	if managed {
		ns.Labels[managedByLabel] = managedBy
	}
	return ns
}

func pod(name, service string, restarts int32) *corev1.Pod {
	return &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "shop-dev", Labels: map[string]string{serviceLabel: service}},
		Spec:       corev1.PodSpec{Containers: []corev1.Container{{Name: service}}},
		Status: corev1.PodStatus{
			Phase: corev1.PodRunning,
			ContainerStatuses: []corev1.ContainerStatus{{
				Name:                 service,
				RestartCount:         restarts,
				State:                corev1.ContainerState{Waiting: &corev1.ContainerStateWaiting{Reason: "CrashLoopBackOff"}},
				LastTerminationState: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{Reason: "OOMKilled", ExitCode: 137}},
			}},
		},
	}
}

func event(name, object, reason string, at time.Time) *corev1.Event {
	return &corev1.Event{
		ObjectMeta:     metav1.ObjectMeta{Name: name, Namespace: "shop-dev"},
		InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: object},
		Type:           "Warning",
		Reason:         reason,
		Message:        reason + " happened",
		LastTimestamp:  metav1.NewTime(at),
	}
}

func TestReadsOnlyLaunchpadNamespaces(t *testing.T) {
	r := &Reader{Client: fake.NewClientset(namespace("kube-system", false), namespace("shop-dev", true))}
	if _, err := r.Read(context.Background(), Request{Namespace: "kube-system"}); err == nil || !strings.Contains(err.Error(), "not managed by Launchpad") {
		t.Fatalf("kube-system: err = %v", err)
	}
	if _, err := r.Read(context.Background(), Request{Namespace: "gone-dev"}); err == nil || !strings.Contains(err.Error(), "does not exist") {
		t.Fatalf("missing namespace: err = %v", err)
	}
	if _, err := r.Read(context.Background(), Request{Namespace: "shop-dev"}); err != nil {
		t.Fatalf("shop-dev: %v", err)
	}
}

func TestReadsOneServiceWithItsEvents(t *testing.T) {
	now := time.Date(2026, 12, 10, 0, 0, 0, 0, time.UTC)
	client := fake.NewClientset(
		namespace("shop-dev", true),
		pod("api-7d9c-x2", "api", 3),
		pod("web-5f6b-k1", "web", 0),
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "redis-0", Namespace: "shop-dev"}, Spec: corev1.PodSpec{Containers: []corev1.Container{{Name: "redis"}}}},
		event("e1", "api-7d9c-x2", "BackOff", now.Add(-time.Minute)),
		event("e2", "web-5f6b-k1", "Pulled", now.Add(-2*time.Minute)),
		event("e3", "api-7d9c-x2", "OOMKilling", now),
	)
	r := &Reader{Client: client, Now: func() time.Time { return now }}
	res, err := r.Read(context.Background(), Request{Namespace: "shop-dev", Service: "api", TailLines: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Pods) != 1 || res.Pods[0].Name != "api-7d9c-x2" || res.Pods[0].Service != "api" {
		t.Fatalf("pods = %+v", res.Pods)
	}
	c := res.Pods[0].Containers[0]
	if c.Restarts != 3 || c.Waiting != "CrashLoopBackOff" || c.LastTermination != "OOMKilled (exit 137)" {
		t.Fatalf("container = %+v", c)
	}
	if len(c.Lines) == 0 {
		t.Fatalf("no lines read")
	}
	deps, err := r.Read(context.Background(), Request{Namespace: "shop-dev", Service: "redis"})
	if err != nil || len(deps.Pods) != 1 || deps.Pods[0].Name != "redis-0" {
		t.Fatalf("redis pods = %+v, %v", deps.Pods, err)
	}
	if len(res.Events) != 2 || res.Events[0].Reason != "OOMKilling" || res.Events[1].Reason != "BackOff" {
		t.Fatalf("events = %+v", res.Events)
	}
}

func TestParsesTimestampsAndKeepsTheTail(t *testing.T) {
	input := "2026-12-10T00:00:01.5Z first\n2026-12-10T00:00:02Z second\nno timestamp\n"
	lines, truncated := parse(strings.NewReader(input), 2)
	if !truncated || len(lines) != 2 {
		t.Fatalf("lines = %+v truncated = %v", lines, truncated)
	}
	if lines[0].Time != "2026-12-10T00:00:02Z" || lines[0].Text != "second" || lines[1].Time != "" || lines[1].Text != "no timestamp" {
		t.Fatalf("lines = %+v", lines)
	}
}
