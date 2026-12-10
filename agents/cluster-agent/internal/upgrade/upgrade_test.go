package upgrade

import (
	"context"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

const digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

func agent(image string) *appsv1.Deployment {
	return &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: "cluster-agent", Namespace: "launchpad-system"},
		Spec: appsv1.DeploymentSpec{Template: corev1.PodTemplateSpec{Spec: corev1.PodSpec{
			Containers: []corev1.Container{{Name: "agent", Image: image}},
		}}},
	}
}

func upgrader(image, current string) *Upgrader {
	return &Upgrader{Client: fake.NewClientset(agent(image)), Namespace: "launchpad-system", Deployment: "cluster-agent", Container: "agent", Current: current}
}

func TestUpgradePatchesOwnDeploymentToTheDigest(t *testing.T) {
	u := upgrader("ghcr.io/example/cluster-agent:0.1.0", "0.1.0")
	res, err := u.Upgrade(context.Background(), Request{Version: "0.2.0", Pinned: "ghcr.io/example/cluster-agent@" + digest})
	if err != nil {
		t.Fatal(err)
	}
	if res.PreviousImage != "ghcr.io/example/cluster-agent:0.1.0" || res.Image != "ghcr.io/example/cluster-agent@"+digest {
		t.Fatalf("result %+v", res)
	}
	dep, _ := u.Client.AppsV1().Deployments("launchpad-system").Get(context.Background(), "cluster-agent", metav1.GetOptions{})
	if got := dep.Spec.Template.Spec.Containers[0].Image; got != "ghcr.io/example/cluster-agent@"+digest {
		t.Fatalf("image %s", got)
	}
}

func TestUpgradeRefusals(t *testing.T) {
	cases := []struct {
		name, image, current string
		req                  Request
		want                 string
	}{
		{"tag only", "ghcr.io/example/cluster-agent:0.1.0", "0.1.0", Request{Version: "0.2.0", Pinned: "ghcr.io/example/cluster-agent:0.2.0"}, "by digest"},
		{"downgrade", "ghcr.io/example/cluster-agent:0.2.0", "0.2.0", Request{Version: "0.1.0", Pinned: "ghcr.io/example/cluster-agent@" + digest}, "already runs"},
		{"same", "ghcr.io/example/cluster-agent:0.2.0", "0.2.0", Request{Version: "0.2.0", Pinned: "ghcr.io/example/cluster-agent@" + digest}, "already runs"},
		{"other repository", "registry.example.internal:5000/lp/cluster-agent:0.1.0", "0.1.0", Request{Version: "0.2.0", Pinned: "ghcr.io/attacker/agent@" + digest}, "LAUNCHPAD_UPGRADE_REPOSITORIES"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := upgrader(c.image, c.current).Upgrade(context.Background(), c.req)
			if err == nil || !strings.Contains(err.Error(), c.want) {
				t.Fatalf("error %v, want %q", err, c.want)
			}
		})
	}
}

func TestUpgradeAllowsListedRepositoryAndDevBuilds(t *testing.T) {
	u := upgrader("registry.example.internal:5000/lp/cluster-agent:main", "dev")
	u.Repositories = []string{"ghcr.io/example/cluster-agent"}
	if _, err := u.Upgrade(context.Background(), Request{Version: "0.2.0", Pinned: "ghcr.io/example/cluster-agent@" + digest}); err != nil {
		t.Fatal(err)
	}
}

func TestRepositoryOf(t *testing.T) {
	for in, want := range map[string]string{
		"ghcr.io/a/b:1.0":                    "ghcr.io/a/b",
		"registry.example.internal:5000/a/b": "registry.example.internal:5000/a/b",
		"registry.example.internal:5000/a:1": "registry.example.internal:5000/a",
		"ghcr.io/a/b@" + digest:              "ghcr.io/a/b",
	} {
		if got := repositoryOf(in); got != want {
			t.Errorf("%s: %s", in, got)
		}
	}
}
