// Package logs reads pod logs and events for the control plane, so people
// and AI agents can troubleshoot a deployment without cluster access. It only
// reads namespaces Launchpad manages, and caps what it returns.
package logs

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/client-go/kubernetes"
)

const (
	managedByLabel  = "app.kubernetes.io/managed-by"
	managedBy       = "agentic-launchpad"
	serviceLabel    = "launchpad/service"
	dependencyLabel = "launchpad/dependency"

	maxLines  = 2000
	maxPods   = 20
	maxEvents = 50
	// Bytes read per container, so one noisy container cannot fill the answer.
	maxBytesPerContainer = 256 << 10
	// Longest line kept; longer ones are cut.
	maxLineLength = 4096
)

// Request mirrors LogsRequest in packages/deploy/src/agent-requests.ts.
type Request struct {
	Namespace    string `json:"namespace"`
	Service      string `json:"service,omitempty"`
	Pod          string `json:"pod,omitempty"`
	TailLines    int64  `json:"tailLines,omitempty"`
	SinceSeconds int64  `json:"sinceSeconds,omitempty"`
	Previous     bool   `json:"previous,omitempty"`
}

type Line struct {
	Time string `json:"time,omitempty"`
	Text string `json:"text"`
}

type Container struct {
	Name            string `json:"name"`
	Ready           bool   `json:"ready"`
	Restarts        int32  `json:"restarts"`
	LastTermination string `json:"lastTermination,omitempty"`
	Waiting         string `json:"waiting,omitempty"`
	Lines           []Line `json:"lines"`
	Truncated       bool   `json:"truncated"`
	Error           string `json:"error,omitempty"`
}

type Pod struct {
	Name       string      `json:"name"`
	Phase      string      `json:"phase"`
	Service    string      `json:"service,omitempty"`
	Node       string      `json:"node,omitempty"`
	StartedAt  string      `json:"startedAt,omitempty"`
	Containers []Container `json:"containers"`
}

type Event struct {
	Type     string `json:"type"`
	Reason   string `json:"reason"`
	Message  string `json:"message"`
	Object   string `json:"object"`
	Count    int32  `json:"count,omitempty"`
	LastSeen string `json:"lastSeen,omitempty"`
}

type Result struct {
	Namespace   string  `json:"namespace"`
	Pods        []Pod   `json:"pods"`
	Events      []Event `json:"events"`
	CollectedAt string  `json:"collectedAt"`
}

// Reader reads logs with the agent's own, read-only access.
type Reader struct {
	Client kubernetes.Interface
	Now    func() time.Time
}

// Handle decodes a request from the control plane and reads it.
func (r *Reader) Handle(ctx context.Context, raw json.RawMessage) (any, error) {
	var req Request
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, fmt.Errorf("reading the request: %w", err)
	}
	return r.Read(ctx, req)
}

// Read returns logs and events for a Launchpad namespace.
func (r *Reader) Read(ctx context.Context, req Request) (*Result, error) {
	if req.Namespace == "" {
		return nil, fmt.Errorf("no namespace given")
	}
	if err := r.checkManaged(ctx, req.Namespace); err != nil {
		return nil, err
	}
	tail := req.TailLines
	if tail <= 0 {
		tail = 200
	}
	tail = min(tail, maxLines)

	opts := metav1.ListOptions{}
	if req.Pod != "" {
		opts.FieldSelector = fields.OneTermEqualSelector("metadata.name", req.Pod).String()
	}
	list, err := r.Client.CoreV1().Pods(req.Namespace).List(ctx, opts)
	if err != nil {
		return nil, fmt.Errorf("listing pods in %s: %w", req.Namespace, err)
	}
	pods := list.Items[:0:0]
	for _, p := range list.Items {
		if (req.Pod == "" || p.Name == req.Pod) && (req.Service == "" || belongsTo(p, req.Service)) {
			pods = append(pods, p)
		}
	}
	sort.Slice(pods, func(i, j int) bool { return pods[i].Name < pods[j].Name })
	if len(pods) > maxPods {
		pods = pods[:maxPods]
	}

	now := time.Now
	if r.Now != nil {
		now = r.Now
	}
	result := &Result{Namespace: req.Namespace, Pods: []Pod{}, Events: []Event{}, CollectedAt: now().UTC().Format(time.RFC3339)}
	names := map[string]bool{}
	for _, pod := range pods {
		names[pod.Name] = true
		result.Pods = append(result.Pods, r.podLogs(ctx, pod, tail, req))
	}
	result.Events = r.events(ctx, req, names)
	return result, nil
}

// checkManaged refuses namespaces Launchpad did not create, so the control
// plane cannot use the agent to read other workloads' logs.
func (r *Reader) checkManaged(ctx context.Context, namespace string) error {
	list, err := r.Client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{
		FieldSelector: fields.OneTermEqualSelector("metadata.name", namespace).String(),
	})
	if err != nil {
		return fmt.Errorf("checking namespace %s: %w", namespace, err)
	}
	var found *corev1.Namespace
	for i := range list.Items {
		if list.Items[i].Name == namespace {
			found = &list.Items[i]
		}
	}
	if found == nil {
		return fmt.Errorf("namespace %s does not exist on this cluster yet; check that Fleet applied the deploy", namespace)
	}
	if found.Labels[managedByLabel] != managedBy {
		return fmt.Errorf("namespace %s is not managed by Launchpad, so its logs are not shared", namespace)
	}
	return nil
}

func (r *Reader) podLogs(ctx context.Context, pod corev1.Pod, tail int64, req Request) Pod {
	out := Pod{
		Name:       pod.Name,
		Phase:      string(pod.Status.Phase),
		Service:    pod.Labels[serviceLabel],
		Node:       pod.Spec.NodeName,
		Containers: []Container{},
	}
	if pod.Status.StartTime != nil {
		out.StartedAt = pod.Status.StartTime.UTC().Format(time.RFC3339)
	}
	statuses := map[string]corev1.ContainerStatus{}
	for _, s := range append(append([]corev1.ContainerStatus{}, pod.Status.InitContainerStatuses...), pod.Status.ContainerStatuses...) {
		statuses[s.Name] = s
	}
	// Init containers matter only while they hold the pod up or failed.
	var names []string
	for _, c := range pod.Spec.InitContainers {
		if s, ok := statuses[c.Name]; ok && !(s.State.Terminated != nil && s.State.Terminated.ExitCode == 0) {
			names = append(names, c.Name)
		}
	}
	for _, c := range pod.Spec.Containers {
		names = append(names, c.Name)
	}
	for _, name := range names {
		s := statuses[name]
		c := Container{Name: name, Ready: s.Ready, Restarts: s.RestartCount, Lines: []Line{}}
		if t := s.LastTerminationState.Terminated; t != nil {
			c.LastTermination = fmt.Sprintf("%s (exit %d)", t.Reason, t.ExitCode)
		}
		if w := s.State.Waiting; w != nil {
			c.Waiting = w.Reason
		}
		c.Lines, c.Truncated, c.Error = r.read(ctx, pod, name, tail, req)
		out.Containers = append(out.Containers, c)
	}
	return out
}

func (r *Reader) read(ctx context.Context, pod corev1.Pod, container string, tail int64, req Request) ([]Line, bool, string) {
	limit := int64(maxBytesPerContainer)
	opts := &corev1.PodLogOptions{
		Container:  container,
		TailLines:  &tail,
		Previous:   req.Previous,
		Timestamps: true,
		LimitBytes: &limit,
	}
	if req.SinceSeconds > 0 {
		since := req.SinceSeconds
		opts.SinceSeconds = &since
	}
	stream, err := r.Client.CoreV1().Pods(pod.Namespace).GetLogs(pod.Name, opts).Stream(ctx)
	if err != nil {
		return []Line{}, false, explain(err, req.Previous)
	}
	defer stream.Close()
	lines, truncated := parse(stream, int(tail))
	return lines, truncated, ""
}

// parse splits Kubernetes' "<RFC3339Nano> <text>" lines.
func parse(stream io.Reader, max int) ([]Line, bool) {
	lines := []Line{}
	read := 0
	scanner := bufio.NewScanner(stream)
	scanner.Buffer(make([]byte, 64<<10), maxBytesPerContainer)
	for scanner.Scan() {
		read += len(scanner.Bytes()) + 1
		text := scanner.Text()
		line := Line{Text: text}
		if ts, rest, ok := strings.Cut(text, " "); ok {
			if t, err := time.Parse(time.RFC3339Nano, ts); err == nil {
				line = Line{Time: t.UTC().Format(time.RFC3339Nano), Text: rest}
			}
		}
		if len(line.Text) > maxLineLength {
			line.Text = line.Text[:maxLineLength] + " [cut]"
		}
		lines = append(lines, line)
	}
	truncated := read >= maxBytesPerContainer
	if len(lines) > max {
		lines, truncated = lines[len(lines)-max:], true
	}
	return lines, truncated
}

// belongsTo matches a service's pods by label, and a dependency's pods, which
// operators create without Launchpad's labels, by label or name.
func belongsTo(pod corev1.Pod, name string) bool {
	if pod.Labels[serviceLabel] != "" {
		return pod.Labels[serviceLabel] == name
	}
	return pod.Labels[dependencyLabel] == name || pod.Name == name || strings.HasPrefix(pod.Name, name+"-")
}

func explain(err error, previous bool) string {
	msg := err.Error()
	if previous && strings.Contains(msg, "previous terminated container") {
		return "no previous instance: this container has not restarted"
	}
	if strings.Contains(msg, "forbidden") {
		return "the agent may not read logs: re-apply deploy/cluster-agent/rbac.yaml from this Launchpad version"
	}
	return msg
}

func (r *Reader) events(ctx context.Context, req Request, pods map[string]bool) []Event {
	list, err := r.Client.CoreV1().Events(req.Namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return []Event{}
	}
	items := list.Items
	sort.Slice(items, func(i, j int) bool { return lastSeen(items[i]).After(lastSeen(items[j])) })
	out := []Event{}
	for _, e := range items {
		if (req.Service != "" || req.Pod != "") && !relevant(e, req, pods) {
			continue
		}
		ev := Event{
			Type:    e.Type,
			Reason:  e.Reason,
			Message: e.Message,
			Object:  e.InvolvedObject.Kind + "/" + e.InvolvedObject.Name,
			Count:   e.Count,
		}
		if t := lastSeen(e); !t.IsZero() {
			ev.LastSeen = t.UTC().Format(time.RFC3339)
		}
		out = append(out, ev)
		if len(out) == maxEvents {
			break
		}
	}
	return out
}

// relevant keeps events about the chosen pods, or the service's Deployment,
// StatefulSet and ReplicaSets (named after the service).
func relevant(e corev1.Event, req Request, pods map[string]bool) bool {
	name := e.InvolvedObject.Name
	if pods[name] {
		return true
	}
	return req.Service != "" && (name == req.Service || strings.HasPrefix(name, req.Service+"-"))
}

func lastSeen(e corev1.Event) time.Time {
	switch {
	case !e.LastTimestamp.IsZero():
		return e.LastTimestamp.Time
	case !e.EventTime.IsZero():
		return e.EventTime.Time
	default:
		return e.FirstTimestamp.Time
	}
}
