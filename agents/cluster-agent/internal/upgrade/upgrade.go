// Package upgrade lets the control plane move this agent to a newer version.
// The control plane only sends an image its gate worker verified the
// signature of, pinned by digest, and never newer than itself. The agent
// checks again what it can: a digest, the same repository it runs from, and
// a newer version. Then it patches its own Deployment, and Kubernetes rolls
// the new pod out before the old one stops.
package upgrade

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
)

// Request is what the control plane sends.
type Request struct {
	Version string `json:"version"`
	Image   string `json:"image"`
	Pinned  string `json:"pinned"`
}

// Result is what the agent answers.
type Result struct {
	Deployment    string `json:"deployment"`
	PreviousImage string `json:"previousImage"`
	Image         string `json:"image"`
}

// Upgrader patches the agent's own Deployment.
type Upgrader struct {
	Client     kubernetes.Interface
	Namespace  string
	Deployment string
	Container  string
	// Current is the running agent's version.
	Current string
	// Repositories the agent may move to besides the one it runs from.
	Repositories []string
}

var pinned = regexp.MustCompile(`^([a-z0-9][a-z0-9.\-_/:]*[a-z0-9])@sha256:[0-9a-f]{64}$`)
var release = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.\-]+)?$`)

// Handle is a work.Handler.
func (u *Upgrader) Handle(ctx context.Context, raw json.RawMessage) (any, error) {
	var req Request
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, fmt.Errorf("reading the request: %w", err)
	}
	return u.Upgrade(ctx, req)
}

// Upgrade checks the request and patches the Deployment.
func (u *Upgrader) Upgrade(ctx context.Context, req Request) (*Result, error) {
	m := pinned.FindStringSubmatch(req.Pinned)
	if m == nil {
		return nil, fmt.Errorf("refusing %q: upgrades must name an image by digest, after its signature was checked", req.Pinned)
	}
	if newer, known := isNewer(req.Version, u.Current); known && !newer {
		return nil, fmt.Errorf("refusing %s: this agent already runs %s", req.Version, u.Current)
	}
	deployments := u.Client.AppsV1().Deployments(u.Namespace)
	dep, err := deployments.Get(ctx, u.Deployment, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("reading deployment %s/%s (re-apply deploy/cluster-agent/rbac.yaml for the upgrade permission): %w", u.Namespace, u.Deployment, err)
	}
	var current string
	for _, c := range dep.Spec.Template.Spec.Containers {
		if c.Name == u.Container {
			current = c.Image
		}
	}
	if current == "" {
		return nil, fmt.Errorf("deployment %s/%s has no container %q", u.Namespace, u.Deployment, u.Container)
	}
	if repo := repositoryOf(current); repo != m[1] && !contains(u.Repositories, m[1]) {
		return nil, fmt.Errorf("refusing %s: this agent runs from %s; list the new repository in LAUNCHPAD_UPGRADE_REPOSITORIES to allow it", m[1], repo)
	}
	patch, _ := json.Marshal(map[string]any{
		"spec": map[string]any{"template": map[string]any{"spec": map[string]any{
			"containers": []map[string]string{{"name": u.Container, "image": req.Pinned}},
		}}},
	})
	if _, err := deployments.Patch(ctx, u.Deployment, types.StrategicMergePatchType, patch, metav1.PatchOptions{FieldManager: "launchpad-cluster-agent"}); err != nil {
		return nil, fmt.Errorf("updating deployment %s/%s (re-apply deploy/cluster-agent/rbac.yaml for the upgrade permission): %w", u.Namespace, u.Deployment, err)
	}
	return &Result{Deployment: u.Namespace + "/" + u.Deployment, PreviousImage: current, Image: req.Pinned}, nil
}

// repositoryOf drops the tag or digest from an image reference.
func repositoryOf(image string) string {
	if i := strings.Index(image, "@"); i >= 0 {
		image = image[:i]
	}
	slash := strings.LastIndex(image, "/")
	if colon := strings.LastIndex(image, ":"); colon > slash {
		image = image[:colon]
	}
	return image
}

// isNewer reports whether a is a newer release than b; known is false when
// either is not a release (a development build).
func isNewer(a, b string) (newer, known bool) {
	pa, pb := release.FindStringSubmatch(a), release.FindStringSubmatch(b)
	if pa == nil || pb == nil {
		return false, false
	}
	for i := 1; i <= 3; i++ {
		x, _ := strconv.Atoi(pa[i])
		y, _ := strconv.Atoi(pb[i])
		if x != y {
			return x > y, true
		}
	}
	// Same numbers: a release is newer than its prerelease.
	return pa[4] == "" && pb[4] != "", true
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if strings.TrimSpace(v) == s {
			return true
		}
	}
	return false
}
