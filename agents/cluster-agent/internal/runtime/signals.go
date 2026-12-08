package runtime

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// Keys under which counts are kept per namespace.
const (
	KeyRequests    = "requests"
	KeyDropIngress = "drop:ingress"
	KeyDropEgress  = "drop:egress"
	// KeyFindingPrefix is followed by the TracingPolicy name.
	KeyFindingPrefix = "finding:"
)

// Traffic sources.
const (
	SourceHubble       = "hubble"
	SourceTraefik      = "traefik"
	SourceIngressNginx = "ingress-nginx"
)

// TrafficSources lists the values LAUNCHPAD_TRAFFIC_SOURCE accepts.
var TrafficSources = []string{SourceHubble, SourceTraefik, SourceIngressNginx}

// PolicyPrefix marks the TracingPolicies whose events count as findings.
const PolicyPrefix = "launchpad-"

// Matcher is one PromQL label matcher, applied the same way to scraped samples.
type Matcher struct {
	Label string
	Regex bool
	Value string
}

func (m Matcher) promQL() string {
	op := "="
	if m.Regex {
		op = "=~"
	}
	return fmt.Sprintf("%s%s%q", m.Label, op, m.Value)
}

func (m Matcher) matches(labels map[string]string) bool {
	v := labels[m.Label]
	if !m.Regex {
		return v == m.Value
	}
	re, err := compiled(m.Value)
	return err == nil && re.MatchString(v)
}

var regexCache sync.Map

func compiled(expr string) (*regexp.Regexp, error) {
	if re, ok := regexCache.Load(expr); ok {
		return re.(*regexp.Regexp), nil
	}
	re, err := regexp.Compile("^(?:" + expr + ")$")
	if err != nil {
		return nil, err
	}
	regexCache.Store(expr, re)
	return re, nil
}

// Hit attributes some of a sample's count to a namespace under a key.
type Hit struct {
	Namespace string
	Key       string
}

// Signal is one counter metric and how its series map to environments.
type Signal struct {
	Metric   string
	Matchers []Matcher
	// GroupBy are the labels the classifier reads. Prometheus queries sum by them.
	GroupBy []string
	// Classify maps one series to the environments it concerns. known holds
	// the Launchpad namespaces on the cluster.
	Classify func(labels map[string]string, known map[string]bool) []Hit
}

func (s Signal) matches(labels map[string]string) bool {
	for _, m := range s.Matchers {
		if !m.matches(labels) {
			return false
		}
	}
	return true
}

func (s Signal) selector() string {
	if len(s.Matchers) == 0 {
		return s.Metric
	}
	parts := make([]string, 0, len(s.Matchers))
	for _, m := range s.Matchers {
		parts = append(parts, m.promQL())
	}
	return s.Metric + "{" + strings.Join(parts, ",") + "}"
}

// namespaceOf prefers exported_namespace: a Prometheus server that scrapes an
// exporter with honor_labels off renames the exporter's own namespace label so
// it does not clash with the target's.
func namespaceOf(labels map[string]string, base string) string {
	if v := labels["exported_"+base]; v != "" {
		return v
	}
	return labels[base]
}

// HubbleTraffic counts forwarded flows into an environment. With ingress
// namespaces set, only flows from those namespaces count, which is traffic
// that came in through the ingress controller; otherwise any flow from outside
// the environment counts. Needs the Hubble flow metric with
// labelsContext=source_namespace,destination_namespace.
func HubbleTraffic(ingressNamespaces []string) Signal {
	from := map[string]bool{}
	for _, ns := range ingressNamespaces {
		if ns = strings.TrimSpace(ns); ns != "" {
			from[ns] = true
		}
	}
	return Signal{
		Metric:   "hubble_flows_processed_total",
		Matchers: []Matcher{{Label: "verdict", Value: "FORWARDED"}},
		GroupBy:  []string{"source_namespace", "destination_namespace"},
		Classify: func(l map[string]string, known map[string]bool) []Hit {
			src, dst := l["source_namespace"], l["destination_namespace"]
			if !known[dst] || src == dst {
				return nil
			}
			if len(from) > 0 && !from[src] {
				return nil
			}
			return []Hit{{dst, KeyRequests}}
		},
	}
}

// TraefikTraffic counts requests per Traefik service. Traefik names services
// from Kubernetes Ingresses <namespace>-<ingress>-<service>-<port>@kubernetes,
// so the namespace is the longest known namespace that prefixes the name.
func TraefikTraffic() Signal {
	return Signal{
		Metric:  "traefik_service_requests_total",
		GroupBy: []string{"service", "exported_service"},
		Classify: func(l map[string]string, known map[string]bool) []Hit {
			svc := l["exported_service"]
			if svc == "" {
				svc = l["service"]
			}
			if ns := traefikNamespace(svc, known); ns != "" {
				return []Hit{{ns, KeyRequests}}
			}
			return nil
		},
	}
}

func traefikNamespace(service string, known map[string]bool) string {
	at := strings.LastIndexByte(service, '@')
	if at < 0 || !strings.HasPrefix(service[at+1:], "kubernetes") {
		return ""
	}
	name := service[:at]
	best := ""
	for ns := range known {
		if strings.HasPrefix(name, ns+"-") && len(ns) > len(best) {
			best = ns
		}
	}
	return best
}

// IngressNginxTraffic counts requests by the namespace of the Ingress.
func IngressNginxTraffic() Signal {
	return Signal{
		Metric:  "nginx_ingress_controller_requests",
		GroupBy: []string{"namespace", "exported_namespace"},
		Classify: func(l map[string]string, known map[string]bool) []Hit {
			if ns := namespaceOf(l, "namespace"); known[ns] {
				return []Hit{{ns, KeyRequests}}
			}
			return nil
		},
	}
}

// TrafficSignal returns the signal for a traffic source name.
func TrafficSignal(source string, ingressNamespaces []string) (Signal, error) {
	switch source {
	case SourceHubble:
		return HubbleTraffic(ingressNamespaces), nil
	case SourceTraefik:
		return TraefikTraffic(), nil
	case SourceIngressNginx:
		return IngressNginxTraffic(), nil
	}
	return Signal{}, fmt.Errorf("unknown traffic source %q (use one of %s)", source, strings.Join(TrafficSources, ", "))
}

// TetragonFindings counts events of Launchpad TracingPolicies per namespace.
// Tetragon labels tetragon_policy_events_total with the pod's namespace when
// its metricsLabelFilter includes namespace (the default).
func TetragonFindings() Signal {
	return Signal{
		Metric:   "tetragon_policy_events_total",
		Matchers: []Matcher{{Label: "policy", Regex: true, Value: regexp.QuoteMeta(PolicyPrefix) + ".+"}},
		GroupBy:  []string{"policy", "namespace", "exported_namespace"},
		Classify: func(l map[string]string, known map[string]bool) []Hit {
			if ns := namespaceOf(l, "namespace"); known[ns] {
				return []Hit{{ns, KeyFindingPrefix + l["policy"]}}
			}
			return nil
		},
	}
}

// HubblePolicyDrops counts flows dropped by network policy: ingress drops into
// an environment and egress drops out of it. Needs the Hubble drop metric with
// labelsContext=source_namespace,destination_namespace.
func HubblePolicyDrops() Signal {
	return Signal{
		Metric:   "hubble_drop_total",
		Matchers: []Matcher{{Label: "reason", Regex: true, Value: "POLICY_DENIED|POLICY_DENY"}},
		GroupBy:  []string{"source_namespace", "destination_namespace"},
		Classify: func(l map[string]string, known map[string]bool) []Hit {
			src, dst := l["source_namespace"], l["destination_namespace"]
			var hits []Hit
			if known[dst] {
				hits = append(hits, Hit{dst, KeyDropIngress})
			}
			if known[src] && src != dst {
				hits = append(hits, Hit{src, KeyDropEgress})
			}
			return hits
		},
	}
}

// seriesKey identifies one series of a signal for counter tracking.
func seriesKey(metric string, labels map[string]string) string {
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	b.WriteString(metric)
	for _, k := range keys {
		b.WriteByte('|')
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(labels[k])
	}
	return b.String()
}
