// Package capacity reads how much room a cluster has: capacity, allocatable,
// requested and (when measured) used resources per node, node pool and
// storage class, the ResourceQuota reserved by Launchpad environments, and
// pods that cannot be scheduled. The control plane turns it into headroom,
// alerts and placement decisions.
package capacity

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
)

// Launchpad labels and annotations (packages/deploy).
const (
	ProjectLabel         = "launchpad/project"
	TierLabel            = "launchpad/tier"
	HibernatedAnnotation = "launchpad/hibernated"
)

// Sources of the used figures.
const (
	SourceRequestsOnly  = "requests-only"
	SourceMetricsServer = "metrics-server"
	SourcePrometheus    = "prometheus"
)

// MaxNodes caps the node detail in one report; pools and totals still count every node.
const MaxNodes = 500

// Resource is one resource on a node, pool or cluster. CPU is in millicores,
// memory and storage in bytes, pods and extended resources in units.
// Used is nil when nothing measured it.
type Resource struct {
	Capacity    int64  `json:"capacity"`
	Allocatable int64  `json:"allocatable"`
	Requested   int64  `json:"requested"`
	Limits      int64  `json:"limits"`
	Used        *int64 `json:"used,omitempty"`
}

// Resources maps a resource name (cpu, memory, ephemeral-storage, pods,
// nvidia.com/gpu, ...) to its figures.
type Resources map[string]Resource

// Node is one node.
type Node struct {
	Name           string    `json:"name"`
	Pool           string    `json:"pool"`
	Ready          bool      `json:"ready"`
	Schedulable    bool      `json:"schedulable"`
	Pressure       []string  `json:"pressure"`
	KubeletVersion string    `json:"kubeletVersion"`
	Pods           int       `json:"pods"`
	Resources      Resources `json:"resources"`
}

// Pool groups nodes by the pool label. Allocatable counts only Ready,
// schedulable nodes; LargestNode is the biggest of those, for the N+1 check.
type Pool struct {
	Name          string           `json:"name"`
	Nodes         int              `json:"nodes"`
	ReadyNodes    int              `json:"readyNodes"`
	CordonedNodes int              `json:"cordonedNodes"`
	Resources     Resources        `json:"resources"`
	LargestNode   map[string]int64 `json:"largestNode"`
}

// StorageClass sums the claims of one class. Available and BackendCapacity
// come from CSIStorageCapacity objects or the Longhorn reader; Used from
// kubelet volume stats in Prometheus. Each is nil when unknown.
type StorageClass struct {
	Name            string `json:"name"`
	Provisioner     string `json:"provisioner"`
	Default         bool   `json:"default"`
	Claims          int    `json:"claims"`
	PendingClaims   int    `json:"pendingClaims"`
	Requested       int64  `json:"requested"`
	Bound           int64  `json:"bound"`
	Available       *int64 `json:"available,omitempty"`
	BackendCapacity *int64 `json:"backendCapacity,omitempty"`
	Used            *int64 `json:"used,omitempty"`
	BackendSource   string `json:"backendSource,omitempty"`
}

// TierQuota is the sum of ResourceQuota hard values in one tier's awake
// Launchpad namespaces.
type TierQuota struct {
	Tier         string           `json:"tier"`
	Environments int              `json:"environments"`
	Asleep       int              `json:"asleep"`
	Hard         map[string]int64 `json:"hard"`
}

// Pending counts pods the scheduler could not place, by reason.
type Pending struct {
	Total       int            `json:"total"`
	ByReason    map[string]int `json:"byReason"`
	ByNamespace map[string]int `json:"byNamespace"`
}

// Capacity is the capacity section of the status report.
type Capacity struct {
	ObservedAt     time.Time      `json:"observedAt"`
	Source         string         `json:"source"`
	PoolLabel      string         `json:"poolLabel"`
	Totals         Resources      `json:"totals"`
	Nodes          []Node         `json:"nodes"`
	NodesTruncated bool           `json:"nodesTruncated,omitempty"`
	Pools          []Pool         `json:"pools"`
	StorageClasses []StorageClass `json:"storageClasses"`
	Quota          []TierQuota    `json:"quota"`
	Pending        Pending        `json:"pending"`
	// Warnings lists parts that could not be read, for example missing RBAC.
	Warnings []string `json:"warnings,omitempty"`
}

// Prometheus answers instant queries; the runtime monitor's client fits.
type Prometheus interface {
	Vector(ctx context.Context, query string) ([]Sample, error)
}

// Sample is one series of an instant vector.
type Sample struct {
	Labels map[string]string
	Value  float64
}

// Collector reads capacity from the cluster.
type Collector struct {
	Client  kubernetes.Interface
	Dynamic dynamic.Interface
	// PoolLabels are tried in order; the first a node carries names its pool.
	// A trailing "*" matches a label prefix, such as node-role.kubernetes.io/*.
	PoolLabels []string
	Prometheus Prometheus
	Now        func() time.Time
}

// DefaultPoolLabels are the node labels tried when none are configured.
var DefaultPoolLabels = []string{"node.kubernetes.io/pool", "node-role.kubernetes.io/*"}

var (
	nodeMetricsGVR  = schema.GroupVersionResource{Group: "metrics.k8s.io", Version: "v1beta1", Resource: "nodes"}
	longhornNodeGVR = schema.GroupVersionResource{Group: "longhorn.io", Version: "v1beta2", Resource: "nodes"}
)

// LonghornProvisioner is Longhorn's CSI driver name.
const LonghornProvisioner = "driver.longhorn.io"

func optional(err error) bool {
	return apierrors.IsNotFound(err) || apierrors.IsForbidden(err) || meta.IsNoMatchError(err)
}

// Collect reads one capacity section. Parts the agent cannot read (no RBAC
// yet, no metrics-server) are left out and named in Warnings; only a failure
// to list nodes is an error.
func (c *Collector) Collect(ctx context.Context) (*Capacity, error) {
	now := time.Now
	if c.Now != nil {
		now = c.Now
	}
	labels := c.PoolLabels
	if len(labels) == 0 {
		labels = DefaultPoolLabels
	}
	out := &Capacity{
		ObservedAt:     now().UTC(),
		Source:         SourceRequestsOnly,
		PoolLabel:      strings.Join(labels, ","),
		Totals:         Resources{},
		Nodes:          []Node{},
		Pools:          []Pool{},
		StorageClasses: []StorageClass{},
		Quota:          []TierQuota{},
		Pending:        Pending{ByReason: map[string]int{}, ByNamespace: map[string]int{}},
	}

	nodes, err := c.Client.CoreV1().Nodes().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, fmt.Errorf("listing nodes: %w", err)
	}
	pods, err := c.Client.CoreV1().Pods("").List(ctx, metav1.ListOptions{})
	if err != nil {
		if !optional(err) {
			return nil, fmt.Errorf("listing pods: %w", err)
		}
		out.Warnings = append(out.Warnings, "pods: "+err.Error())
		pods = &corev1.PodList{}
	}

	byNode := map[string]*Node{}
	for i := range nodes.Items {
		n := nodeFrom(&nodes.Items[i], labels)
		byNode[n.Name] = &n
	}
	launchpadNS := c.launchpadNamespaces(ctx, out)
	for i := range pods.Items {
		p := &pods.Items[i]
		if p.Status.Phase == corev1.PodSucceeded || p.Status.Phase == corev1.PodFailed {
			continue
		}
		if p.Spec.NodeName == "" {
			if reason, ok := unschedulable(p); ok {
				out.Pending.Total++
				out.Pending.ByReason[reason]++
				if launchpadNS[p.Namespace] {
					out.Pending.ByNamespace[p.Namespace]++
				}
			}
			continue
		}
		n, ok := byNode[p.Spec.NodeName]
		if !ok {
			continue
		}
		n.Pods++
		req, lim := podRequests(p)
		for name, v := range req {
			r := n.Resources[name]
			r.Requested += v
			n.Resources[name] = r
		}
		for name, v := range lim {
			r := n.Resources[name]
			r.Limits += v
			n.Resources[name] = r
		}
	}
	for _, n := range byNode {
		r := n.Resources["pods"]
		r.Requested = int64(n.Pods)
		n.Resources["pods"] = r
	}

	if used, ok := c.nodeUsage(ctx); ok {
		out.Source = SourceMetricsServer
		for name, u := range used {
			if n, ok := byNode[name]; ok {
				for res, v := range u {
					r := n.Resources[res]
					v := v
					r.Used = &v
					n.Resources[res] = r
				}
			}
		}
	} else {
		out.Warnings = append(out.Warnings, "metrics.k8s.io: node usage unavailable; used figures are not measured")
	}

	names := make([]string, 0, len(byNode))
	for name := range byNode {
		names = append(names, name)
	}
	sort.Strings(names)
	pools := map[string]*Pool{}
	for _, name := range names {
		n := byNode[name]
		addTotals(out.Totals, n)
		pool, ok := pools[n.Pool]
		if !ok {
			pool = &Pool{Name: n.Pool, Resources: Resources{}, LargestNode: map[string]int64{}}
			pools[n.Pool] = pool
		}
		pool.Nodes++
		if n.Ready {
			pool.ReadyNodes++
		}
		if !n.Schedulable {
			pool.CordonedNodes++
		}
		addTotals(pool.Resources, n)
		if n.Ready && n.Schedulable {
			if n.Resources["cpu"].Allocatable > pool.LargestNode["cpu"] {
				for res, r := range n.Resources {
					pool.LargestNode[res] = r.Allocatable
				}
			}
		}
		if len(out.Nodes) < MaxNodes {
			out.Nodes = append(out.Nodes, *n)
		} else {
			out.NodesTruncated = true
		}
	}
	poolNames := make([]string, 0, len(pools))
	for name := range pools {
		poolNames = append(poolNames, name)
	}
	sort.Strings(poolNames)
	for _, name := range poolNames {
		out.Pools = append(out.Pools, *pools[name])
	}

	c.storage(ctx, out)
	c.quota(ctx, out)
	return out, nil
}

// addTotals adds a node's figures to a pool or cluster total. Allocatable
// counts only Ready, schedulable nodes, because nothing new lands elsewhere.
func addTotals(into Resources, n *Node) {
	for name, r := range n.Resources {
		t := into[name]
		t.Capacity += r.Capacity
		if n.Ready && n.Schedulable {
			t.Allocatable += r.Allocatable
		}
		t.Requested += r.Requested
		t.Limits += r.Limits
		if r.Used != nil {
			v := *r.Used
			if t.Used != nil {
				v += *t.Used
			}
			t.Used = &v
		}
		into[name] = t
	}
}

func nodeFrom(n *corev1.Node, poolLabels []string) Node {
	out := Node{
		Name:           n.Name,
		Pool:           poolOf(n.Labels, poolLabels),
		Schedulable:    !n.Spec.Unschedulable,
		Pressure:       []string{},
		KubeletVersion: n.Status.NodeInfo.KubeletVersion,
		Resources:      Resources{},
	}
	for _, cond := range n.Status.Conditions {
		switch cond.Type {
		case corev1.NodeReady:
			out.Ready = cond.Status == corev1.ConditionTrue
		case corev1.NodeMemoryPressure, corev1.NodeDiskPressure, corev1.NodePIDPressure:
			if cond.Status == corev1.ConditionTrue {
				out.Pressure = append(out.Pressure, string(cond.Type))
			}
		}
	}
	for name, q := range n.Status.Capacity {
		if !tracked(string(name)) {
			continue
		}
		r := out.Resources[string(name)]
		r.Capacity = amount(string(name), q)
		out.Resources[string(name)] = r
	}
	for name, q := range n.Status.Allocatable {
		if !tracked(string(name)) {
			continue
		}
		r := out.Resources[string(name)]
		r.Allocatable = amount(string(name), q)
		out.Resources[string(name)] = r
	}
	return out
}

// tracked keeps core resources and extended resources (GPUs and the like),
// and drops hugepages and attachable-volume counters.
func tracked(name string) bool {
	switch name {
	case "cpu", "memory", "ephemeral-storage", "pods":
		return true
	}
	if strings.HasPrefix(name, "hugepages-") || strings.HasPrefix(name, "attachable-volumes-") {
		return false
	}
	return strings.Contains(name, "/")
}

func amount(name string, q resource.Quantity) int64 {
	if name == "cpu" {
		return q.MilliValue()
	}
	return q.Value()
}

func poolOf(labels map[string]string, keys []string) string {
	for _, key := range keys {
		if prefix, ok := strings.CutSuffix(key, "*"); ok {
			var matches []string
			for k := range labels {
				if rest, ok := strings.CutPrefix(k, prefix); ok && rest != "" {
					matches = append(matches, rest)
				}
			}
			if len(matches) > 0 {
				sort.Strings(matches)
				return strings.Join(matches, "+")
			}
			continue
		}
		if v := labels[key]; v != "" {
			return v
		}
	}
	return "default"
}

// podRequests is what the scheduler reserves for a pod: the larger of the
// sum of app containers and the largest init container, plus pod overhead.
func podRequests(p *corev1.Pod) (requests, limits map[string]int64) {
	requests, limits = map[string]int64{}, map[string]int64{}
	add := func(into map[string]int64, list corev1.ResourceList) {
		for name, q := range list {
			if tracked(string(name)) {
				into[string(name)] += amount(string(name), q)
			}
		}
	}
	for _, c := range p.Spec.Containers {
		add(requests, c.Resources.Requests)
		add(limits, c.Resources.Limits)
	}
	for _, c := range p.Spec.InitContainers {
		if c.RestartPolicy != nil && *c.RestartPolicy == corev1.ContainerRestartPolicyAlways {
			// Sidecars run alongside the app containers.
			add(requests, c.Resources.Requests)
			add(limits, c.Resources.Limits)
			continue
		}
		for name, q := range c.Resources.Requests {
			if v := amount(string(name), q); tracked(string(name)) && v > requests[string(name)] {
				requests[string(name)] = v
			}
		}
	}
	add(requests, p.Spec.Overhead)
	return requests, limits
}

// unschedulable reports whether the scheduler gave up on a pod, and why.
func unschedulable(p *corev1.Pod) (string, bool) {
	for _, cond := range p.Status.Conditions {
		if cond.Type == corev1.PodScheduled && cond.Status == corev1.ConditionFalse && cond.Reason == corev1.PodReasonUnschedulable {
			return PendingReason(cond.Message), true
		}
	}
	return "", false
}

// PendingReason condenses a scheduler message such as
// "0/3 nodes are available: 3 Insufficient cpu." into a stable key.
func PendingReason(msg string) string {
	m := strings.ToLower(msg)
	if i := strings.Index(m, "insufficient "); i >= 0 {
		rest := m[i+len("insufficient "):]
		if end := strings.IndexAny(rest, ", "); end >= 0 {
			rest = rest[:end]
		}
		return "insufficient-" + strings.TrimRight(rest, ".")
	}
	switch {
	case strings.Contains(m, "persistentvolumeclaim"):
		return "pvc-unbound"
	case strings.Contains(m, "affinity") || strings.Contains(m, "selector"):
		return "node-affinity"
	case strings.Contains(m, "taint"):
		return "taints"
	case strings.Contains(m, "too many pods"):
		return "insufficient-pods"
	}
	return "other"
}

// nodeUsage reads live CPU and memory from metrics.k8s.io.
func (c *Collector) nodeUsage(ctx context.Context) (map[string]map[string]int64, bool) {
	if c.Dynamic == nil {
		return nil, false
	}
	list, err := c.Dynamic.Resource(nodeMetricsGVR).List(ctx, metav1.ListOptions{})
	if err != nil || len(list.Items) == 0 {
		return nil, false
	}
	out := map[string]map[string]int64{}
	for _, item := range list.Items {
		usage, _, _ := unstructured.NestedStringMap(item.Object, "usage")
		u := map[string]int64{}
		for name, raw := range usage {
			q, err := resource.ParseQuantity(raw)
			if err != nil {
				continue
			}
			u[name] = amount(name, q)
		}
		out[item.GetName()] = u
	}
	return out, true
}

func (c *Collector) launchpadNamespaces(ctx context.Context, out *Capacity) map[string]bool {
	result := map[string]bool{}
	nss, err := c.Client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{LabelSelector: ProjectLabel})
	if err != nil {
		out.Warnings = append(out.Warnings, "namespaces: "+err.Error())
		return result
	}
	for _, ns := range nss.Items {
		result[ns.Name] = true
	}
	return result
}

func (c *Collector) quota(ctx context.Context, out *Capacity) {
	nss, err := c.Client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{LabelSelector: ProjectLabel})
	if err != nil {
		return
	}
	tiers := map[string]*TierQuota{}
	for _, ns := range nss.Items {
		tier := ns.Labels[TierLabel]
		if tier == "" {
			continue
		}
		t, ok := tiers[tier]
		if !ok {
			t = &TierQuota{Tier: tier, Hard: map[string]int64{}}
			tiers[tier] = t
		}
		quotas, err := c.Client.CoreV1().ResourceQuotas(ns.Name).List(ctx, metav1.ListOptions{})
		if err != nil {
			if optional(err) {
				out.Warnings = append(out.Warnings, "resourcequotas: "+err.Error())
				return
			}
			continue
		}
		asleep := ns.Annotations[HibernatedAnnotation] == "true"
		for _, q := range quotas.Items {
			if q.Annotations[HibernatedAnnotation] == "true" {
				asleep = true
			}
		}
		if asleep {
			t.Asleep++
			continue
		}
		t.Environments++
		for _, q := range quotas.Items {
			for name, v := range q.Spec.Hard {
				key := string(name)
				switch key {
				case "requests.cpu", "requests.memory", "requests.storage", "pods", "requests.ephemeral-storage":
				default:
					if !strings.HasPrefix(key, "requests.") || !strings.Contains(key, "/") {
						continue
					}
				}
				res := strings.TrimPrefix(key, "requests.")
				t.Hard[res] += amount(res, v)
			}
		}
	}
	names := make([]string, 0, len(tiers))
	for name := range tiers {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		out.Quota = append(out.Quota, *tiers[name])
	}
}
