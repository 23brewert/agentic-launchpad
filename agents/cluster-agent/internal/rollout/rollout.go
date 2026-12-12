// Package rollout promotes, aborts and retries canary and blue-green releases
// (Argo Rollouts) when the control plane asks. It touches only Rollouts in
// namespaces Launchpad manages, the same way the kubectl argo rollouts
// plugin does: by patching the Rollout and its status.
package rollout

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/status"
)

// Request is one control action, as the control plane sends it.
type Request struct {
	Namespace string `json:"namespace"`
	Service   string `json:"service"`
	// Action is promote (next step, or switch traffic for blue-green),
	// promoteFull (skip the remaining steps), abort or retry.
	Action string `json:"action"`
}

// Result says what was done.
type Result struct {
	Action string `json:"action"`
	Done   bool   `json:"done"`
}

var dnsLabel = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$`)

// Controller runs rollout requests.
type Controller struct {
	Client  kubernetes.Interface
	Dynamic dynamic.Interface
}

// Handle runs one request.
func (c *Controller) Handle(ctx context.Context, raw json.RawMessage) (any, error) {
	var req Request
	if err := json.Unmarshal(raw, &req); err != nil {
		return nil, fmt.Errorf("reading request: %w", err)
	}
	if !dnsLabel.MatchString(req.Namespace) || !dnsLabel.MatchString(req.Service) {
		return nil, fmt.Errorf("invalid namespace or service")
	}
	// Only Launchpad's own environments: the namespace carries its project label.
	ns, err := c.Client.CoreV1().Namespaces().Get(ctx, req.Namespace, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("reading namespace %s: %w", req.Namespace, err)
	}
	if ns.Labels[status.ProjectLabel] == "" {
		return nil, fmt.Errorf("namespace %s is not a Launchpad environment", req.Namespace)
	}
	rollouts := c.Dynamic.Resource(status.RolloutsGVR).Namespace(req.Namespace)
	obj, err := rollouts.Get(ctx, req.Service, metav1.GetOptions{})
	if err != nil {
		return nil, fmt.Errorf("reading rollout %s: %w", req.Service, err)
	}
	if obj.GetLabels()[status.ServiceLabel] != req.Service {
		return nil, fmt.Errorf("rollout %s is not a Launchpad service", req.Service)
	}
	var specPatch, statusPatch map[string]any
	switch req.Action {
	case "promote":
		specPatch = map[string]any{"spec": map[string]any{"paused": false}}
		statusPatch = map[string]any{"status": map[string]any{"pauseConditions": nil}}
	case "promoteFull":
		specPatch = map[string]any{"spec": map[string]any{"paused": false}}
		statusPatch = map[string]any{"status": map[string]any{"pauseConditions": nil, "promoteFull": true}}
	case "abort":
		statusPatch = map[string]any{"status": map[string]any{"abort": true}}
	case "retry":
		statusPatch = map[string]any{"status": map[string]any{"abort": false}}
	default:
		return nil, fmt.Errorf("unknown action %q", req.Action)
	}
	if specPatch != nil {
		if err := patch(ctx, rollouts, req.Service, specPatch); err != nil {
			return nil, err
		}
	}
	if err := patch(ctx, rollouts, req.Service, statusPatch, "status"); err != nil {
		return nil, err
	}
	return Result{Action: req.Action, Done: true}, nil
}

func patch(ctx context.Context, r dynamic.ResourceInterface, name string, body map[string]any, sub ...string) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	if _, err := r.Patch(ctx, name, types.MergePatchType, data, metav1.PatchOptions{}, sub...); err != nil {
		return fmt.Errorf("patching rollout %s: %w", name, err)
	}
	return nil
}
