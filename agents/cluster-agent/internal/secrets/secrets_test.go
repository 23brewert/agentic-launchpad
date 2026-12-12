package secrets

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/fake"
)

func listing(ns, json string) *corev1.ConfigMap {
	return &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name: "launchpad-generated-secrets", Namespace: ns,
			Labels: map[string]string{ConfigMapLabel: "true"},
		},
		Data: map[string]string{DataKey: json},
	}
}

func TestBuildExpandsTemplates(t *testing.T) {
	n := 0
	Random = func() (string, error) { n++; return []string{"u", "p"}[n-1], nil }
	t.Cleanup(func() { Random = defaultRandom })
	data, err := Build(Spec{
		Name: "objects-config", Keys: []string{"rootUser", "rootPassword"},
		Templates: map[string]string{"config.env": "USER=${rootUser}\nPASS=${rootPassword}\n"},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := string(data["config.env"]); got != "USER=u\nPASS=p\n" {
		t.Fatalf("config.env = %q", got)
	}
}

func TestBuildRejectsUnknownPlaceholder(t *testing.T) {
	if _, err := Build(Spec{Name: "x", Keys: []string{"a"}, Templates: map[string]string{"t": "${b}"}}); err == nil {
		t.Fatal("expected an error for an unknown key")
	}
}

func TestRandomIsLongAndUnique(t *testing.T) {
	a, _ := Random()
	b, _ := Random()
	if len(a) < 40 || a == b {
		t.Fatalf("weak random values %q %q", a, b)
	}
}

func TestReconcileCreatesMissingAndKeepsExisting(t *testing.T) {
	existing := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "cache-redis-auth", Namespace: "shop-dev"},
		Data:       map[string][]byte{"password": []byte("keep-me")},
	}
	client := fake.NewClientset(
		listing("shop-dev", `[{"name":"cache-redis-auth","keys":["password"]},{"name":"objects-user","keys":["CONSOLE_ACCESS_KEY","CONSOLE_SECRET_KEY"]}]`),
		listing("broken-dev", `not json`),
		existing,
	)
	res := Reconcile(context.Background(), client)
	if len(res.Created) != 1 || res.Created[0] != "shop-dev/objects-user" {
		t.Fatalf("created %v", res.Created)
	}
	if len(res.Errors) != 1 {
		t.Fatalf("errors %v", res.Errors)
	}
	kept, _ := client.CoreV1().Secrets("shop-dev").Get(context.Background(), "cache-redis-auth", metav1.GetOptions{})
	if string(kept.Data["password"]) != "keep-me" {
		t.Fatal("existing secret was overwritten")
	}
	user, _ := client.CoreV1().Secrets("shop-dev").Get(context.Background(), "objects-user", metav1.GetOptions{})
	if len(user.Data["CONSOLE_SECRET_KEY"]) == 0 || user.Labels[ManagedByLabel] != managedBy {
		t.Fatalf("bad secret %+v", user)
	}
	// A second pass is a no-op.
	if again := Reconcile(context.Background(), client); len(again.Created) != 0 {
		t.Fatalf("second pass created %v", again.Created)
	}
}

func TestReconcileSetsTypeAndLabels(t *testing.T) {
	client := fake.NewClientset(listing("shop-dev", `[{"name":"orders-db-share-billing","keys":["password"],"templates":{"username":"share_billing"},"type":"kubernetes.io/basic-auth","labels":{"cnpg.io/reload":"true","app.kubernetes.io/managed-by":"someone-else"}}]`))
	if res := Reconcile(context.Background(), client); len(res.Errors) != 0 {
		t.Fatal(res.Errors)
	}
	got, _ := client.CoreV1().Secrets("shop-dev").Get(context.Background(), "orders-db-share-billing", metav1.GetOptions{})
	if got.Type != corev1.SecretTypeBasicAuth || got.Labels["cnpg.io/reload"] != "true" || got.Labels[ManagedByLabel] != managedBy {
		t.Fatalf("type %q labels %v", got.Type, got.Labels)
	}
	if string(got.Data["username"]) != "share_billing" || len(got.Data["password"]) == 0 {
		t.Fatalf("data %v", got.Data)
	}
}
