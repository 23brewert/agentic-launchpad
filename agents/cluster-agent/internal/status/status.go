// Package status reads the state of every Launchpad environment on the
// cluster: its services' rollouts and its catalog services' health.
package status

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/capacity"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/flows"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/runtime"
)

// Labels written by packages/deploy.
const (
	ProjectLabel    = "launchpad/project"
	TierLabel       = "launchpad/tier"
	ServiceLabel    = "launchpad/service"
	DependencyLabel = "launchpad/dependency"
)

// Environment phases.
const (
	PhaseReady       = "ready"
	PhaseProgressing = "progressing"
	PhaseDegraded    = "degraded"
)

// Report is what the agent sends to the control plane. Its JSON shape matches
// ClusterStatusReport in packages/deploy.
type Report struct {
	Cluster      string        `json:"cluster"`
	AgentVersion string        `json:"agentVersion"`
	ObservedAt   time.Time     `json:"observedAt"`
	Environments []Environment `json:"environments"`
	// Capacity and Components are sent every capacity interval, not every
	// sync; older control planes ignore them.
	Capacity   *capacity.Capacity `json:"capacity,omitempty"`
	Components *capacity.Health   `json:"components,omitempty"`
}

// Environment is one project environment (one namespace).
type Environment struct {
	Namespace string `json:"namespace"`
	Project   string `json:"project"`
	Tier      string `json:"tier"`
	Phase     string `json:"phase"`
	// URLs maps each exposed service to its public URL, read from its Ingress.
	URLs         map[string]string `json:"urls"`
	Services     []Service         `json:"services"`
	Dependencies []Dependency      `json:"dependencies"`
	// Traffic and Runtime come from the runtime monitor when it is enabled.
	Traffic *runtime.Traffic `json:"traffic,omitempty"`
	Runtime *runtime.Runtime `json:"runtime,omitempty"`
	// Connections is the connection map from Hubble Relay, when enabled.
	Connections *flows.Connections `json:"connections,omitempty"`
	// Secrets is the sync state of each ExternalSecret, so the control plane
	// can say which secret values are missing from the store.
	Secrets []SecretStatus `json:"secrets,omitempty"`
}

// SecretStatus is one ExternalSecret rendered from launchpad.yaml secrets.
type SecretStatus struct {
	Name  string `json:"name"`
	Ready bool   `json:"ready"`
	// Reason is the ExternalSecret Ready condition's reason, such as
	// SecretSyncedError when a key is missing from the store.
	Reason  string `json:"reason,omitempty"`
	Message string `json:"message,omitempty"`
}

var externalSecretsGVR = schema.GroupVersionResource{Group: "external-secrets.io", Version: "v1", Resource: "externalsecrets"}

// secretStatuses reads the namespace's ExternalSecrets. Clusters without the
// operator report none.
func (c *Collector) secretStatuses(ctx context.Context, ns string) ([]SecretStatus, error) {
	list, err := c.Dynamic.Resource(externalSecretsGVR).Namespace(ns).List(ctx, metav1.ListOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) || meta.IsNoMatchError(err) {
			return nil, nil
		}
		return nil, fmt.Errorf("listing externalsecrets in %s: %w", ns, err)
	}
	out := make([]SecretStatus, 0, len(list.Items))
	for i := range list.Items {
		obj := &list.Items[i]
		st := SecretStatus{Name: obj.GetName(), Reason: "Pending"}
		conds, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
		for _, raw := range conds {
			cond, ok := raw.(map[string]any)
			if !ok || cond["type"] != "Ready" {
				continue
			}
			st.Ready = cond["status"] == "True"
			st.Reason, _ = cond["reason"].(string)
			msg, _ := cond["message"].(string)
			if len(msg) > 300 {
				msg = msg[:300]
			}
			st.Message = msg
		}
		out = append(out, st)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Service is one Deployment rendered from launchpad.yaml.
type Service struct {
	Name            string `json:"name"`
	Image           string `json:"image"`
	DesiredReplicas int32  `json:"desiredReplicas"`
	ReadyReplicas   int32  `json:"readyReplicas"`
	Ready           bool   `json:"ready"`
	Failed          bool   `json:"failed"`
	Message         string `json:"message,omitempty"`
	// RunningSince is when the ReplicaSet of the current pod template was
	// created: how long this version has run. Gates use it for runtime soak.
	RunningSince *time.Time `json:"runningSince,omitempty"`
	// PodProblem says why pods are not ready (unschedulable, image pull,
	// crash loop, failing health check), when the service is not ready.
	PodProblem string `json:"podProblem,omitempty"`
	// Rollout is set for services released with a canary or blue-green
	// strategy (Argo Rollouts); older agents leave it out.
	Rollout *RolloutState `json:"rollout,omitempty"`
}

// Dependency is one catalog service instance.
type Dependency struct {
	Name    string `json:"name"`
	Kind    string `json:"kind"`
	Ready   bool   `json:"ready"`
	Message string `json:"message,omitempty"`
	// PodProblem says why the instance's pods are not ready.
	PodProblem string `json:"podProblem,omitempty"`
}

type catalogKind struct {
	gvr   schema.GroupVersionResource
	kind  string // launchpad catalog kind
	ready func(ctx context.Context, c *Collector, obj *unstructured.Unstructured) (bool, string)
}

var catalogKinds = []catalogKind{
	{schema.GroupVersionResource{Group: "postgresql.cnpg.io", Version: "v1", Resource: "clusters"}, "postgres", cnpgReady},
	{schema.GroupVersionResource{Group: "redis.redis.opstreelabs.in", Version: "v1beta2", Resource: "redis"}, "redis", statefulSetReady},
	{schema.GroupVersionResource{Group: "redis.redis.opstreelabs.in", Version: "v1beta2", Resource: "redisreplications"}, "redis", statefulSetReady},
	{schema.GroupVersionResource{Group: "minio.min.io", Version: "v2", Resource: "tenants"}, "bucket", tenantReady},
}

// Collector reads environment state from the cluster.
type Collector struct {
	Client  kubernetes.Interface
	Dynamic dynamic.Interface
	Now     func() time.Time
	// Signals adds traffic and runtime findings per namespace; optional.
	Signals func(ctx context.Context, now time.Time, namespaces []string) map[string]runtime.EnvSignals
	// Connections adds each namespace's connection map; optional.
	Connections func(now time.Time, namespaces []string) map[string]*flows.Connections
}

// Collect builds a report for every namespace that carries a project label.
func (c *Collector) Collect(ctx context.Context, cluster, version string) (*Report, error) {
	nss, err := c.Client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{LabelSelector: ProjectLabel})
	if err != nil {
		return nil, fmt.Errorf("listing namespaces: %w", err)
	}
	now := time.Now
	if c.Now != nil {
		now = c.Now
	}
	report := &Report{Cluster: cluster, AgentVersion: version, ObservedAt: now().UTC(), Environments: []Environment{}}
	sort.Slice(nss.Items, func(i, j int) bool { return nss.Items[i].Name < nss.Items[j].Name })
	var signals map[string]runtime.EnvSignals
	if c.Signals != nil {
		names := make([]string, 0, len(nss.Items))
		for _, ns := range nss.Items {
			names = append(names, ns.Name)
		}
		signals = c.Signals(ctx, report.ObservedAt, names)
	}
	var conns map[string]*flows.Connections
	if c.Connections != nil {
		names := make([]string, 0, len(nss.Items))
		for _, ns := range nss.Items {
			names = append(names, ns.Name)
		}
		conns = c.Connections(report.ObservedAt, names)
	}
	for _, ns := range nss.Items {
		env, err := c.environment(ctx, ns)
		if err != nil {
			return nil, err
		}
		if sig, ok := signals[ns.Name]; ok {
			env.Traffic = sig.Traffic
			env.Runtime = sig.Runtime
		}
		env.Connections = conns[ns.Name]
		report.Environments = append(report.Environments, env)
	}
	return report, nil
}

func (c *Collector) environment(ctx context.Context, ns corev1.Namespace) (Environment, error) {
	env := Environment{
		Namespace:    ns.Name,
		Project:      ns.Labels[ProjectLabel],
		Tier:         ns.Labels[TierLabel],
		URLs:         map[string]string{},
		Services:     []Service{},
		Dependencies: []Dependency{},
	}
	ingresses, err := c.Client.NetworkingV1().Ingresses(ns.Name).List(ctx, metav1.ListOptions{LabelSelector: ServiceLabel})
	if err != nil {
		return env, fmt.Errorf("listing ingresses in %s: %w", ns.Name, err)
	}
	for _, ing := range ingresses.Items {
		if url := ingressURL(&ing); url != "" {
			env.URLs[ing.Labels[ServiceLabel]] = url
		}
	}
	deps, err := c.Client.AppsV1().Deployments(ns.Name).List(ctx, metav1.ListOptions{LabelSelector: ServiceLabel})
	if err != nil {
		return env, fmt.Errorf("listing deployments in %s: %w", ns.Name, err)
	}
	// An agent upgraded before its RBAC still reports; it just cannot say
	// how long each version has run.
	sets, err := c.Client.AppsV1().ReplicaSets(ns.Name).List(ctx, metav1.ListOptions{LabelSelector: ServiceLabel})
	if apierrors.IsForbidden(err) {
		sets, err = &appsv1.ReplicaSetList{}, nil
	}
	if err != nil {
		return env, fmt.Errorf("listing replicasets in %s: %w", ns.Name, err)
	}
	// Pods are listed only when something is not ready, to say why.
	var pods []corev1.Pod
	podsListed := false
	listPods := func() []corev1.Pod {
		if !podsListed {
			podsListed = true
			if list, err := c.Client.CoreV1().Pods(ns.Name).List(ctx, metav1.ListOptions{}); err == nil {
				pods = list.Items
			}
		}
		return pods
	}
	for i := range deps.Items {
		svc := service(&deps.Items[i])
		svc.RunningSince = runningSince(&deps.Items[i], sets.Items)
		if !svc.Ready {
			svc.PodProblem = podProblem(podsOf(listPods(), deps.Items[i].Spec.Selector))
		}
		env.Services = append(env.Services, svc)
	}
	rolled, err := c.rolloutServices(ctx, ns.Name, listPods)
	if err != nil {
		return env, err
	}
	env.Services = append(env.Services, rolled...)
	for _, ck := range catalogKinds {
		list, err := c.Dynamic.Resource(ck.gvr).Namespace(ns.Name).List(ctx, metav1.ListOptions{})
		if err != nil {
			if apierrors.IsNotFound(err) || meta.IsNoMatchError(err) {
				continue // operator not installed on this cluster
			}
			return env, fmt.Errorf("listing %s in %s: %w", ck.gvr.Resource, ns.Name, err)
		}
		for i := range list.Items {
			obj := &list.Items[i]
			ready, msg := ck.ready(ctx, c, obj)
			problem := ""
			if !ready {
				problem = podProblem(podsNamed(listPods(), obj.GetName()))
			}
			names := strings.Split(obj.GetLabels()[DependencyLabel], ".")
			for _, name := range names {
				if name == "" {
					name = obj.GetName()
				}
				env.Dependencies = append(env.Dependencies, Dependency{Name: name, Kind: ck.kind, Ready: ready, Message: msg, PodProblem: problem})
			}
		}
	}
	secrets, err := c.secretStatuses(ctx, ns.Name)
	if err != nil {
		return env, err
	}
	env.Secrets = secrets
	sort.Slice(env.Services, func(i, j int) bool { return env.Services[i].Name < env.Services[j].Name })
	sort.Slice(env.Dependencies, func(i, j int) bool { return env.Dependencies[i].Name < env.Dependencies[j].Name })
	env.Phase = phase(env)
	return env, nil
}

func service(d *appsv1.Deployment) Service {
	s := Service{Name: d.Labels[ServiceLabel], ReadyReplicas: d.Status.ReadyReplicas, DesiredReplicas: 1}
	if d.Spec.Replicas != nil {
		s.DesiredReplicas = *d.Spec.Replicas
	}
	if len(d.Spec.Template.Spec.Containers) > 0 {
		s.Image = d.Spec.Template.Spec.Containers[0].Image
	}
	upToDate := d.Status.ObservedGeneration >= d.Generation && d.Status.UpdatedReplicas == s.DesiredReplicas
	s.Ready = upToDate && d.Status.ReadyReplicas >= s.DesiredReplicas && d.Status.UnavailableReplicas == 0
	for _, cond := range d.Status.Conditions {
		if cond.Type == appsv1.DeploymentProgressing && cond.Status == corev1.ConditionFalse {
			s.Failed = true
			s.Message = cond.Message
		}
		if cond.Type == appsv1.DeploymentReplicaFailure && cond.Status == corev1.ConditionTrue {
			s.Failed = true
			s.Message = cond.Message
		}
	}
	return s
}

// revisionAnnotation is set by the Deployment controller on a Deployment and
// on each of its ReplicaSets.
const revisionAnnotation = "deployment.kubernetes.io/revision"

// runningSince finds the ReplicaSet of the Deployment's current revision and
// returns its creation time. A rollback reuses an old ReplicaSet, so the time
// is then when that version first ran; soak time is meant for that version.
func runningSince(d *appsv1.Deployment, sets []appsv1.ReplicaSet) *time.Time {
	rev := d.Annotations[revisionAnnotation]
	if rev == "" {
		return nil
	}
	for i := range sets {
		rs := &sets[i]
		if rs.Annotations[revisionAnnotation] != rev || !metav1.IsControlledBy(rs, d) {
			continue
		}
		t := rs.CreationTimestamp.UTC()
		return &t
	}
	return nil
}

func ingressURL(ing *networkingv1.Ingress) string {
	if len(ing.Spec.Rules) == 0 || ing.Spec.Rules[0].Host == "" {
		return ""
	}
	rule := ing.Spec.Rules[0]
	scheme := "http"
	for _, tls := range ing.Spec.TLS {
		for _, h := range tls.Hosts {
			if h == rule.Host {
				scheme = "https"
			}
		}
	}
	path := "/"
	if rule.HTTP != nil && len(rule.HTTP.Paths) > 0 && rule.HTTP.Paths[0].Path != "" {
		path = rule.HTTP.Paths[0].Path
	}
	return scheme + "://" + rule.Host + path
}

func phase(env Environment) string {
	ready := true
	for _, s := range env.Services {
		if s.Failed {
			return PhaseDegraded
		}
		ready = ready && s.Ready
	}
	for _, d := range env.Dependencies {
		ready = ready && d.Ready
	}
	if ready {
		return PhaseReady
	}
	return PhaseProgressing
}

func cnpgReady(_ context.Context, _ *Collector, obj *unstructured.Unstructured) (bool, string) {
	phase, _, _ := unstructured.NestedString(obj.Object, "status", "phase")
	conds, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	for _, raw := range conds {
		cond, ok := raw.(map[string]any)
		if ok && cond["type"] == "Ready" {
			return cond["status"] == "True", phase
		}
	}
	return false, phase
}

// The Redis operator has no status for standalone instances; its StatefulSet
// carries the operator's name for the resource.
func statefulSetReady(ctx context.Context, c *Collector, obj *unstructured.Unstructured) (bool, string) {
	sts, err := c.Client.AppsV1().StatefulSets(obj.GetNamespace()).Get(ctx, obj.GetName(), metav1.GetOptions{})
	if err != nil {
		if apierrors.IsNotFound(err) {
			return false, "waiting for the operator to create pods"
		}
		return false, err.Error()
	}
	want := int32(1)
	if sts.Spec.Replicas != nil {
		want = *sts.Spec.Replicas
	}
	return want > 0 && sts.Status.ReadyReplicas >= want, fmt.Sprintf("%d of %d ready", sts.Status.ReadyReplicas, want)
}

func tenantReady(_ context.Context, _ *Collector, obj *unstructured.Unstructured) (bool, string) {
	health, _, _ := unstructured.NestedString(obj.Object, "status", "healthStatus")
	state, _, _ := unstructured.NestedString(obj.Object, "status", "currentState")
	return health == "green", state
}
