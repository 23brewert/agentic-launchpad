// Package secrets creates the secrets that rendered environments ask for.
//
// The renderer never writes secret values to Git. Instead each environment
// namespace carries a ConfigMap, labelled launchpad/generated-secrets=true,
// whose secrets.json lists the secrets its catalog services need. The agent
// creates each missing one with random values. It only ever creates secrets:
// it never reads, updates or deletes them, so it needs no read access to any
// secret in the cluster.
package secrets

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

const (
	// ConfigMapLabel selects the ConfigMaps that list generated secrets.
	ConfigMapLabel = "launchpad/generated-secrets"
	// DataKey is the ConfigMap key holding the JSON list.
	DataKey = "secrets.json"
	// ManagedByLabel marks secrets the agent created.
	ManagedByLabel = "app.kubernetes.io/managed-by"
	managedBy      = "launchpad-cluster-agent"
	randomBytes    = 32
)

// Spec is one entry in secrets.json, as written by packages/deploy.
type Spec struct {
	Name      string            `json:"name"`
	Keys      []string          `json:"keys"`
	Templates map[string]string `json:"templates,omitempty"`
	// Type is the Secret type, for example kubernetes.io/basic-auth. Empty is Opaque.
	Type string `json:"type,omitempty"`
	// Labels are added to the Secret, for example cnpg.io/reload for
	// CloudNativePG managed role passwords. The managed-by label always wins.
	Labels map[string]string `json:"labels,omitempty"`
}

// Result says what one reconcile pass did.
type Result struct {
	Created []string // namespace/name
	Errors  []error
}

var placeholder = regexp.MustCompile(`\$\{([A-Za-z0-9_]+)\}`)

// Random returns a URL-safe random string. Replaced in tests.
var Random = defaultRandom

func defaultRandom() (string, error) {
	b := make([]byte, randomBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// Build fills the keys with random values and expands the templates.
func Build(spec Spec) (map[string][]byte, error) {
	values := make(map[string]string, len(spec.Keys))
	data := make(map[string][]byte, len(spec.Keys)+len(spec.Templates))
	for _, key := range spec.Keys {
		v, err := Random()
		if err != nil {
			return nil, fmt.Errorf("generating %s: %w", key, err)
		}
		values[key] = v
		data[key] = []byte(v)
	}
	for key, tmpl := range spec.Templates {
		var missing string
		out := placeholder.ReplaceAllStringFunc(tmpl, func(m string) string {
			name := placeholder.FindStringSubmatch(m)[1]
			v, ok := values[name]
			if !ok {
				missing = name
			}
			return v
		})
		if missing != "" {
			return nil, fmt.Errorf("template %s refers to unknown key %s", key, missing)
		}
		data[key] = []byte(out)
	}
	return data, nil
}

// Reconcile creates every listed secret that does not exist yet.
func Reconcile(ctx context.Context, client kubernetes.Interface) Result {
	var res Result
	cms, err := client.CoreV1().ConfigMaps(metav1.NamespaceAll).List(ctx, metav1.ListOptions{
		LabelSelector: ConfigMapLabel + "=true",
	})
	if err != nil {
		res.Errors = append(res.Errors, fmt.Errorf("listing generated-secret ConfigMaps: %w", err))
		return res
	}
	sort.Slice(cms.Items, func(i, j int) bool { return cms.Items[i].Namespace < cms.Items[j].Namespace })
	for _, cm := range cms.Items {
		var specs []Spec
		if err := json.Unmarshal([]byte(cm.Data[DataKey]), &specs); err != nil {
			res.Errors = append(res.Errors, fmt.Errorf("%s/%s: reading %s: %w", cm.Namespace, cm.Name, DataKey, err))
			continue
		}
		for _, spec := range specs {
			id := cm.Namespace + "/" + spec.Name
			data, err := Build(spec)
			if err != nil {
				res.Errors = append(res.Errors, fmt.Errorf("%s: %w", id, err))
				continue
			}
			secret := &corev1.Secret{
				ObjectMeta: metav1.ObjectMeta{
					Name:      spec.Name,
					Namespace: cm.Namespace,
					Labels:    secretLabels(spec),
				},
				Type: secretType(spec),
				Data: data,
			}
			_, err = client.CoreV1().Secrets(cm.Namespace).Create(ctx, secret, metav1.CreateOptions{})
			switch {
			case err == nil:
				res.Created = append(res.Created, id)
			case apierrors.IsAlreadyExists(err):
				// Never overwrite: the running services already use the existing values.
			default:
				res.Errors = append(res.Errors, fmt.Errorf("%s: creating secret: %w", id, err))
			}
		}
	}
	return res
}

func secretLabels(spec Spec) map[string]string {
	labels := make(map[string]string, len(spec.Labels)+1)
	for k, v := range spec.Labels {
		labels[k] = v
	}
	labels[ManagedByLabel] = managedBy
	return labels
}

func secretType(spec Spec) corev1.SecretType {
	if spec.Type == "" {
		return corev1.SecretTypeOpaque
	}
	return corev1.SecretType(spec.Type)
}
