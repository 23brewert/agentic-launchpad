package capacity

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

// Component is the health of one platform component Launchpad depends on.
type Component struct {
	Name      string `json:"name"`
	Namespace string `json:"namespace,omitempty"`
	// Installed is false when the component was not found; whether that
	// matters is the control plane's call.
	Installed bool   `json:"installed"`
	Ready     bool   `json:"ready"`
	Version   string `json:"version,omitempty"`
	Message   string `json:"message,omitempty"`
}

// Health is the components section of the status report.
type Health struct {
	ObservedAt        time.Time   `json:"observedAt"`
	KubernetesVersion string      `json:"kubernetesVersion"`
	Distribution      string      `json:"distribution"`
	Components        []Component `json:"components"`
	// APIs are the group/versions the API server serves ("v1",
	// "postgresql.cnpg.io/v1", ...), so the control plane can tell whether
	// the operators a deploy needs are installed.
	APIs []string `json:"apis,omitempty"`
	// GitRepos are the Fleet GitRepos on this cluster, when Fleet's manager
	// runs here (Rancher's own cluster), so the control plane can tell
	// whether one watches the GitOps repository. Nil when none can be listed.
	GitRepos []GitRepo `json:"gitRepos,omitempty"`
	// IngressClasses are the cluster's IngressClasses, so a deploy can tell
	// whether the class it renders has a controller. Nil when they cannot be
	// listed (an agent whose RBAC predates the list).
	IngressClasses []IngressClass `json:"ingressClasses,omitempty"`
}

// IngressClass is one IngressClass and the controller that serves it.
type IngressClass struct {
	Name       string `json:"name"`
	Controller string `json:"controller"`
	Default    bool   `json:"default,omitempty"`
}

// GitRepo is what the control plane needs to know about a Fleet GitRepo.
type GitRepo struct {
	Namespace string   `json:"namespace"`
	Name      string   `json:"name"`
	Repo      string   `json:"repo"`
	Branch    string   `json:"branch,omitempty"`
	Paths     []string `json:"paths,omitempty"`
	Ready     bool     `json:"ready"`
	Message   string   `json:"message,omitempty"`
	// Commit is the Git commit Fleet last fetched for the GitRepo.
	Commit string `json:"commit,omitempty"`
}

// MaxGitRepos caps the GitRepos in a report.
const MaxGitRepos = 100

// MaxAPIs caps the API list in a report.
const MaxAPIs = 1000

// Probe finds a component by workload. Candidates are tried in order; the
// first that exists is the component.
type Probe struct {
	Name       string
	Candidates []Workload
}

// Workload is a Deployment or DaemonSet in a namespace.
type Workload struct {
	Kind      string // Deployment or DaemonSet
	Namespace string
	Name      string
}

// DefaultProbes are the components Launchpad relies on, at their usual
// locations. LAUNCHPAD_COMPONENTS overrides a location.
var DefaultProbes = []Probe{
	{Name: "fleet-agent", Candidates: []Workload{
		{"Deployment", "cattle-fleet-system", "fleet-agent"},
		{"Deployment", "cattle-fleet-local-system", "fleet-agent"},
	}},
	{Name: "cilium", Candidates: []Workload{{"DaemonSet", "kube-system", "cilium"}}},
	{Name: "hubble-relay", Candidates: []Workload{{"Deployment", "kube-system", "hubble-relay"}}},
	{Name: "tetragon", Candidates: []Workload{{"DaemonSet", "kube-system", "tetragon"}}},
	{Name: "cert-manager", Candidates: []Workload{{"Deployment", "cert-manager", "cert-manager"}}},
	{Name: "external-secrets", Candidates: []Workload{{"Deployment", "external-secrets", "external-secrets"}}},
	{Name: "opencost", Candidates: []Workload{{"Deployment", "opencost", "opencost"}}},
	{Name: "metrics-server", Candidates: []Workload{
		{"Deployment", "kube-system", "rke2-metrics-server"},
		{"Deployment", "kube-system", "metrics-server"},
	}},
	{Name: "cloudnative-pg", Candidates: []Workload{{"Deployment", "cnpg-system", "cnpg-controller-manager"}}},
}

// ParseProbeOverrides reads "name=Kind/namespace/name,..." (Kind defaults to
// Deployment when only namespace/name is given) and replaces those probes.
func ParseProbeOverrides(spec string, probes []Probe) ([]Probe, error) {
	out := append([]Probe(nil), probes...)
	for _, part := range strings.Split(spec, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		name, loc, ok := strings.Cut(part, "=")
		if !ok {
			return nil, fmt.Errorf("%q: use name=namespace/workload", part)
		}
		segs := strings.Split(loc, "/")
		var w Workload
		switch len(segs) {
		case 2:
			w = Workload{"Deployment", segs[0], segs[1]}
		case 3:
			if segs[0] != "Deployment" && segs[0] != "DaemonSet" {
				return nil, fmt.Errorf("%q: kind must be Deployment or DaemonSet", part)
			}
			w = Workload{segs[0], segs[1], segs[2]}
		default:
			return nil, fmt.Errorf("%q: use name=namespace/workload or name=Kind/namespace/workload", part)
		}
		replaced := false
		for i := range out {
			if out[i].Name == name {
				out[i] = Probe{Name: name, Candidates: []Workload{w}}
				replaced = true
			}
		}
		if !replaced {
			out = append(out, Probe{Name: name, Candidates: []Workload{w}})
		}
	}
	return out, nil
}

var (
	certificateGVR    = schema.GroupVersionResource{Group: "cert-manager.io", Version: "v1", Resource: "certificates"}
	externalSecretGVR = schema.GroupVersionResource{Group: "external-secrets.io", Version: "v1", Resource: "externalsecrets"}
	gitRepoGVR        = schema.GroupVersionResource{Group: "fleet.cattle.io", Version: "v1alpha1", Resource: "gitrepos"}
)

// CertificateExpiryWarning is how soon an expiring certificate is reported.
const CertificateExpiryWarning = 14 * 24 * time.Hour

// Components probes every component, plus the API server version, the
// distribution, and the CSI drivers behind the cluster's storage classes.
func (c *Collector) Components(ctx context.Context, probes []Probe, storageProvisioners []string) (*Health, error) {
	now := time.Now
	if c.Now != nil {
		now = c.Now
	}
	h := &Health{ObservedAt: now().UTC(), Components: []Component{}}
	if v, err := c.Client.Discovery().ServerVersion(); err == nil {
		h.KubernetesVersion = v.GitVersion
	}
	h.Distribution = Distribution(h.KubernetesVersion)
	if h.Distribution == "kubernetes" {
		if nodes, err := c.Client.CoreV1().Nodes().List(ctx, metav1.ListOptions{Limit: 1}); err == nil && len(nodes.Items) > 0 {
			h.Distribution = distributionFromNode(nodes.Items[0].Status.NodeInfo.KubeletVersion, nodes.Items[0].Labels)
		}
	}
	launchpadNS := map[string]bool{}
	if nss, err := c.Client.CoreV1().Namespaces().List(ctx, metav1.ListOptions{LabelSelector: ProjectLabel}); err == nil {
		for _, ns := range nss.Items {
			launchpadNS[ns.Name] = true
		}
	}
	for _, p := range probes {
		comp := c.probe(ctx, p)
		switch p.Name {
		case "cert-manager":
			if comp.Installed {
				if msg := c.certificateIssues(ctx, now(), launchpadNS); msg != "" {
					comp.Ready = false
					comp.Message = msg
				}
			}
		case "external-secrets":
			if comp.Installed {
				if msg := c.externalSecretIssues(ctx, launchpadNS); msg != "" {
					comp.Ready = false
					comp.Message = msg
				}
			}
		case "metrics-server":
			if comp.Installed && comp.Ready {
				if _, ok := c.nodeUsage(ctx); !ok {
					comp.Ready = false
					comp.Message = "metrics.k8s.io does not answer"
				}
			}
		}
		h.Components = append(h.Components, comp)
	}
	h.Components = append(h.Components, c.csiDrivers(ctx, storageProvisioners)...)
	h.APIs = c.apis()
	h.GitRepos = c.gitRepos(ctx)
	h.IngressClasses = c.ingressClasses(ctx)
	return h, nil
}

// gitRepos lists Fleet GitRepos in every namespace. A cluster without Fleet's
// manager, or an agent without the list permission, reports none.
func (c *Collector) gitRepos(ctx context.Context) []GitRepo {
	if c.Dynamic == nil {
		return nil
	}
	list, err := c.Dynamic.Resource(gitRepoGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	out := []GitRepo{}
	for _, item := range list.Items {
		g := GitRepo{Namespace: item.GetNamespace(), Name: item.GetName()}
		g.Repo, _, _ = unstructured.NestedString(item.Object, "spec", "repo")
		g.Branch, _, _ = unstructured.NestedString(item.Object, "spec", "branch")
		g.Paths, _, _ = unstructured.NestedStringSlice(item.Object, "spec", "paths")
		g.Commit, _, _ = unstructured.NestedString(item.Object, "status", "commit")
		conditions, _, _ := unstructured.NestedSlice(item.Object, "status", "conditions")
		for _, raw := range conditions {
			cond, ok := raw.(map[string]any)
			if !ok || cond["type"] != "Ready" {
				continue
			}
			g.Ready = cond["status"] == "True"
			if msg, ok := cond["message"].(string); ok && !g.Ready {
				g.Message = truncate(msg, 512)
			}
		}
		out = append(out, g)
		if len(out) >= MaxGitRepos {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Namespace+"/"+out[i].Name < out[j].Namespace+"/"+out[j].Name
	})
	return out
}

// ingressClasses lists IngressClasses; nil when the agent may not list them.
func (c *Collector) ingressClasses(ctx context.Context) []IngressClass {
	list, err := c.Client.NetworkingV1().IngressClasses().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	out := []IngressClass{}
	for _, ic := range list.Items {
		out = append(out, IngressClass{
			Name:       ic.Name,
			Controller: ic.Spec.Controller,
			Default:    ic.Annotations["ingressclass.kubernetes.io/is-default-class"] == "true",
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// apis lists every group/version the API server serves. Discovery needs no
// RBAC beyond what every authenticated client has.
func (c *Collector) apis() []string {
	groups, err := c.Client.Discovery().ServerGroups()
	if err != nil || groups == nil {
		return nil
	}
	seen := map[string]bool{}
	for _, g := range groups.Groups {
		for _, v := range g.Versions {
			seen[v.GroupVersion] = true
		}
	}
	out := make([]string, 0, len(seen))
	for gv := range seen {
		out = append(out, gv)
	}
	sort.Strings(out)
	if len(out) > MaxAPIs {
		out = out[:MaxAPIs]
	}
	return out
}

func (c *Collector) probe(ctx context.Context, p Probe) Component {
	for _, w := range p.Candidates {
		var ready bool
		var version, message string
		switch w.Kind {
		case "DaemonSet":
			ds, err := c.Client.AppsV1().DaemonSets(w.Namespace).Get(ctx, w.Name, metav1.GetOptions{})
			if err != nil {
				continue
			}
			ready = ds.Status.DesiredNumberScheduled > 0 && ds.Status.NumberReady == ds.Status.DesiredNumberScheduled
			if !ready {
				message = fmt.Sprintf("%d of %d pods ready", ds.Status.NumberReady, ds.Status.DesiredNumberScheduled)
			}
			version = imageVersion(ds.Spec.Template.Spec.Containers, p.Name, w.Name)
		default:
			d, err := c.Client.AppsV1().Deployments(w.Namespace).Get(ctx, w.Name, metav1.GetOptions{})
			if err != nil {
				continue
			}
			ready, message = deploymentReady(d)
			version = imageVersion(d.Spec.Template.Spec.Containers, p.Name, w.Name)
		}
		return Component{Name: p.Name, Namespace: w.Namespace, Installed: true, Ready: ready, Version: version, Message: message}
	}
	return Component{Name: p.Name, Installed: false}
}

func deploymentReady(d *appsv1.Deployment) (bool, string) {
	want := int32(1)
	if d.Spec.Replicas != nil {
		want = *d.Spec.Replicas
	}
	if want == 0 {
		return false, "scaled to zero"
	}
	if d.Status.AvailableReplicas < want {
		return false, fmt.Sprintf("%d of %d replicas available", d.Status.AvailableReplicas, want)
	}
	return true, ""
}

// imageVersion is the image tag of the component's main container, without
// a digest. Charts often put a helper first (Tetragon's DaemonSet starts with
// export-stdout, a Hubble exporter with its own version), so the container
// named like the component wins, then one whose image is named like it, then
// the first.
func imageVersion(containers []corev1.Container, names ...string) string {
	if len(containers) == 0 {
		return ""
	}
	pick := containers[0]
	match := func(f func(corev1.Container, string) bool) bool {
		for _, c := range containers {
			for _, n := range names {
				if n != "" && f(c, n) {
					pick = c
					return true
				}
			}
		}
		return false
	}
	_ = match(func(c corev1.Container, n string) bool { return c.Name == n }) ||
		match(func(c corev1.Container, n string) bool { return imageName(c.Image) == n })
	return imageTag(pick.Image)
}

// imageName is the last path segment of an image reference, without tag or digest.
func imageName(ref string) string {
	if at := strings.Index(ref, "@"); at >= 0 {
		ref = ref[:at]
	}
	slash := strings.LastIndex(ref, "/")
	if colon := strings.LastIndex(ref, ":"); colon > slash {
		ref = ref[:colon]
	}
	return ref[slash+1:]
}

func imageTag(ref string) string {
	if at := strings.Index(ref, "@"); at >= 0 {
		ref = ref[:at]
	}
	slash := strings.LastIndex(ref, "/")
	if colon := strings.LastIndex(ref, ":"); colon > slash {
		return ref[colon+1:]
	}
	return ""
}

func (c *Collector) certificateIssues(ctx context.Context, now time.Time, launchpadNS map[string]bool) string {
	if c.Dynamic == nil {
		return ""
	}
	list, err := c.Dynamic.Resource(certificateGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		return ""
	}
	var failing, expiring []string
	for _, cert := range list.Items {
		if !launchpadNS[cert.GetNamespace()] {
			continue
		}
		id := cert.GetNamespace() + "/" + cert.GetName()
		if !conditionTrue(&cert, "Ready") {
			failing = append(failing, id)
			continue
		}
		if after, ok, _ := unstructured.NestedString(cert.Object, "status", "notAfter"); ok {
			if t, err := time.Parse(time.RFC3339, after); err == nil && t.Sub(now) < CertificateExpiryWarning {
				expiring = append(expiring, id)
			}
		}
	}
	return issues(failing, "certificates not ready", expiring, "expiring within 14 days")
}

func (c *Collector) externalSecretIssues(ctx context.Context, launchpadNS map[string]bool) string {
	if c.Dynamic == nil {
		return ""
	}
	list, err := c.Dynamic.Resource(externalSecretGVR).List(ctx, metav1.ListOptions{})
	if err != nil {
		return ""
	}
	var failing []string
	for _, es := range list.Items {
		if launchpadNS[es.GetNamespace()] && !conditionTrue(&es, "Ready") {
			failing = append(failing, es.GetNamespace()+"/"+es.GetName())
		}
	}
	return issues(failing, "external secrets not synced", nil, "")
}

func issues(a []string, aLabel string, b []string, bLabel string) string {
	var parts []string
	for _, x := range []struct {
		items []string
		label string
	}{{a, aLabel}, {b, bLabel}} {
		if len(x.items) == 0 {
			continue
		}
		sort.Strings(x.items)
		shown := x.items
		if len(shown) > 5 {
			shown = shown[:5]
		}
		more := ""
		if len(x.items) > len(shown) {
			more = fmt.Sprintf(" and %d more", len(x.items)-len(shown))
		}
		parts = append(parts, fmt.Sprintf("%d %s: %s%s", len(x.items), x.label, strings.Join(shown, ", "), more))
	}
	return strings.Join(parts, "; ")
}

func conditionTrue(obj *unstructured.Unstructured, kind string) bool {
	conds, _, _ := unstructured.NestedSlice(obj.Object, "status", "conditions")
	for _, raw := range conds {
		cond, _ := raw.(map[string]any)
		if cond["type"] == kind {
			return cond["status"] == "True"
		}
	}
	return false
}

// csiDrivers reports, for each provisioner behind a storage class, whether
// its CSIDriver is registered. In-tree and non-CSI provisioners are skipped.
func (c *Collector) csiDrivers(ctx context.Context, provisioners []string) []Component {
	if len(provisioners) == 0 {
		return nil
	}
	list, err := c.Client.StorageV1().CSIDrivers().List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil
	}
	registered := map[string]bool{}
	for _, d := range list.Items {
		registered[d.Name] = true
	}
	seen := map[string]bool{}
	var out []Component
	for _, p := range provisioners {
		if seen[p] || strings.HasPrefix(p, "kubernetes.io/") || p == "rancher.io/local-path" {
			continue
		}
		seen[p] = true
		comp := Component{Name: "csi:" + p, Installed: registered[p], Ready: registered[p]}
		if !registered[p] {
			comp.Message = "no CSIDriver registered for a storage class provisioner"
		}
		out = append(out, comp)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Distribution guesses the Kubernetes distribution from the server version.
func Distribution(gitVersion string) string {
	switch {
	case strings.Contains(gitVersion, "+rke2"):
		return "rke2"
	case strings.Contains(gitVersion, "+k3s"):
		return "k3s"
	case strings.Contains(gitVersion, "-eks-"):
		return "eks"
	case strings.Contains(gitVersion, "-gke."):
		return "gke"
	}
	return "kubernetes"
}

func distributionFromNode(kubelet string, labels map[string]string) string {
	if d := Distribution(kubelet); d != "kubernetes" {
		return d
	}
	for k := range labels {
		if strings.HasPrefix(k, "kubernetes.azure.com/") {
			return "aks"
		}
	}
	return "kubernetes"
}
