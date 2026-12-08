package runtime

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

const hubbleText = `# HELP hubble_flows_processed_total Total number of flows processed
# TYPE hubble_flows_processed_total counter
hubble_flows_processed_total{destination_namespace="shop-prod",protocol="TCP",source_namespace="kube-system",subtype="to-endpoint",type="Trace",verdict="FORWARDED"} 120
hubble_flows_processed_total{destination_namespace="shop-prod",protocol="TCP",source_namespace="shop-prod",subtype="to-endpoint",type="Trace",verdict="FORWARDED"} 900
hubble_flows_processed_total{destination_namespace="shop-prod",protocol="TCP",source_namespace="cattle-monitoring-system",subtype="to-endpoint",type="Trace",verdict="FORWARDED"} 50
hubble_flows_processed_total{destination_namespace="shop-dev",protocol="TCP",source_namespace="kube-system",subtype="",type="Drop",verdict="DROPPED"} 7
# TYPE hubble_drop_total counter
hubble_drop_total{destination_namespace="shop-prod",protocol="TCP",reason="POLICY_DENIED",source_namespace="other-dev"} 3
hubble_drop_total{destination_namespace="",protocol="TCP",reason="POLICY_DENIED",source_namespace="shop-prod"} 2
hubble_drop_total{destination_namespace="shop-prod",protocol="UDP",reason="CT_MAP_INSERTION_FAILED",source_namespace=""} 9
hubble_dns_queries_total{qtypes="A",rcode=""} 1e3
`

func TestParseText(t *testing.T) {
	samples, err := ParseText(strings.NewReader(hubbleText), map[string]bool{"hubble_flows_processed_total": true})
	if err != nil {
		t.Fatal(err)
	}
	if len(samples) != 4 {
		t.Fatalf("want 4 flow samples, got %d", len(samples))
	}
	if samples[0].Labels["source_namespace"] != "kube-system" || samples[0].Value != 120 {
		t.Fatalf("first sample %+v", samples[0])
	}
	all, err := ParseText(strings.NewReader(hubbleText), nil)
	if err != nil {
		t.Fatal(err)
	}
	if last := all[len(all)-1]; last.Name != "hubble_dns_queries_total" || last.Value != 1000 {
		t.Fatalf("last %+v", last)
	}
}

func TestParseTextEscapesAndErrors(t *testing.T) {
	samples, err := ParseText(strings.NewReader(`m{a="x\"y\\z",b="line\nbreak"} 2 1700000000000`+"\nplain 3\n"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if samples[0].Labels["a"] != `x"y\z` || samples[0].Labels["b"] != "line\nbreak" || samples[1].Value != 3 {
		t.Fatalf("%+v", samples)
	}
	for _, bad := range []string{`m{a=x} 1`, `m{a="x} 1`, `m{a="x"}`, `m{a="x"} abc`} {
		if _, err := ParseText(strings.NewReader(bad), nil); err == nil {
			t.Errorf("%q: want error", bad)
		}
	}
}

func classify(t *testing.T, sig Signal, text string, known ...string) map[Hit]float64 {
	t.Helper()
	samples, err := ParseText(strings.NewReader(text), map[string]bool{sig.Metric: true})
	if err != nil {
		t.Fatal(err)
	}
	k := map[string]bool{}
	for _, ns := range known {
		k[ns] = true
	}
	out := map[Hit]float64{}
	for _, s := range samples {
		if !sig.matches(s.Labels) {
			continue
		}
		for _, h := range sig.Classify(s.Labels, k) {
			out[h] += s.Value
		}
	}
	return out
}

func TestHubbleTrafficCountsIngressFlowsOnly(t *testing.T) {
	got := classify(t, HubbleTraffic([]string{"kube-system"}), hubbleText, "shop-prod", "shop-dev")
	if len(got) != 1 || got[Hit{"shop-prod", KeyRequests}] != 120 {
		t.Fatalf("%v", got)
	}
	// Without ingress namespaces any flow from outside the environment counts.
	got = classify(t, HubbleTraffic(nil), hubbleText, "shop-prod", "shop-dev")
	if got[Hit{"shop-prod", KeyRequests}] != 170 {
		t.Fatalf("%v", got)
	}
}

func TestHubblePolicyDrops(t *testing.T) {
	got := classify(t, HubblePolicyDrops(), hubbleText, "shop-prod")
	if got[Hit{"shop-prod", KeyDropIngress}] != 3 || got[Hit{"shop-prod", KeyDropEgress}] != 2 || len(got) != 2 {
		t.Fatalf("%v", got)
	}
}

func TestTraefikTraffic(t *testing.T) {
	text := `traefik_service_requests_total{code="200",method="GET",protocol="http",service="shop-prod-web-web-8080@kubernetes"} 40
traefik_service_requests_total{code="200",method="GET",protocol="http",service="shop-prod-extra-web-web-80@kubernetes"} 5
traefik_service_requests_total{code="200",method="GET",protocol="http",exported_service="shop-dev-web-web-8080@kubernetes",service="traefik"} 2
traefik_service_requests_total{code="200",method="GET",protocol="http",service="shop-prod-web@file"} 1
traefik_service_requests_total{code="200",method="GET",protocol="http",service="api@internal"} 9
`
	got := classify(t, TraefikTraffic(), text, "shop-prod", "shop-prod-extra", "shop-dev")
	want := map[Hit]float64{{"shop-prod", KeyRequests}: 40, {"shop-prod-extra", KeyRequests}: 5, {"shop-dev", KeyRequests}: 2}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestIngressNginxTraffic(t *testing.T) {
	text := `nginx_ingress_controller_requests{ingress="web",namespace="shop-prod",status="200"} 11
nginx_ingress_controller_requests{exported_namespace="shop-dev",ingress="web",namespace="kube-system",status="200"} 4
nginx_ingress_controller_requests{ingress="x",namespace="other",status="200"} 4
`
	got := classify(t, IngressNginxTraffic(), text, "shop-prod", "shop-dev")
	if got[Hit{"shop-prod", KeyRequests}] != 11 || got[Hit{"shop-dev", KeyRequests}] != 4 || len(got) != 2 {
		t.Fatalf("%v", got)
	}
}

func TestTetragonFindings(t *testing.T) {
	text := `tetragon_policy_events_total{binary="/bin/sh",hook="kprobe:security_bprm_check",namespace="shop-prod",pod="web-1",policy="launchpad-shell-exec",workload="web"} 2
tetragon_policy_events_total{binary="/usr/bin/curl",hook="kprobe:tcp_connect",namespace="shop-prod",pod="web-1",policy="other-policy",workload="web"} 8
tetragon_policy_events_total{binary="/xmrig",hook="kprobe:tcp_connect",exported_namespace="shop-dev",namespace="kube-system",policy="launchpad-crypto-mining",workload="web"} 1
`
	got := classify(t, TetragonFindings(), text, "shop-prod", "shop-dev")
	if got[Hit{"shop-prod", "finding:launchpad-shell-exec"}] != 2 || got[Hit{"shop-dev", "finding:launchpad-crypto-mining"}] != 1 || len(got) != 2 {
		t.Fatalf("%v", got)
	}
}

func TestTrackerWindowResetsAndGaps(t *testing.T) {
	start := time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC)
	tr := &Tracker{Window: time.Hour, MaxGap: 3 * time.Minute}
	hit := []Hit{{"shop-prod", KeyRequests}}
	obs := func(at time.Duration, v float64) {
		tr.Observe(start.Add(at), []Observed{{Key: "s", Value: v, Hits: hit}})
	}
	total := func(at time.Duration) (float64, Observation) {
		r := tr.Result(start.Add(at))
		c := r.ByNamespace["shop-prod"]
		if c == nil {
			return 0, r
		}
		return c.Totals[KeyRequests], r
	}

	obs(0, 1000) // baseline: what happened before the agent watched is unknown
	if v, r := total(0); v != 0 || r.Coverage != 0 {
		t.Fatalf("baseline counted %v, coverage %v", v, r.Coverage)
	}
	obs(time.Minute, 1010)
	obs(2*time.Minute, 1010)
	obs(3*time.Minute, 5) // the exporter restarted: count from zero
	v, r := total(3 * time.Minute)
	if v != 15 || r.Coverage != 3*time.Minute {
		t.Fatalf("total %v coverage %v", v, r.Coverage)
	}
	if last := r.ByNamespace["shop-prod"].LastIncrease[KeyRequests]; !last.Equal(start.Add(3 * time.Minute)) {
		t.Fatalf("last increase %v", last)
	}

	// A long gap starts a new baseline; the increase across it is not counted.
	obs(20*time.Minute, 500)
	v, r = total(20 * time.Minute)
	if v != 15 || r.Coverage != 0 {
		t.Fatalf("after gap total %v coverage %v", v, r.Coverage)
	}
	obs(21*time.Minute, 501)
	tr.Gap()
	obs(22*time.Minute, 600)
	if v, _ := total(22 * time.Minute); v != 16 {
		t.Fatalf("after explicit gap total %v", v)
	}

	// Increases older than the window drop out.
	obs(23*time.Minute, 600)
	for m := 24; m <= 90; m++ {
		obs(time.Duration(m)*time.Minute, 600)
	}
	v, r = total(90 * time.Minute)
	if v != 0 || r.Coverage != time.Hour {
		t.Fatalf("old increases kept: %v coverage %v", v, r.Coverage)
	}
	if c := r.ByNamespace["shop-prod"]; c != nil && !c.LastIncrease[KeyRequests].IsZero() {
		t.Fatalf("last increase outside the window is reported")
	}
}

func TestParseTargets(t *testing.T) {
	got, err := ParseTargets(" dns+http://hubble-metrics.kube-system.svc:9965/metrics, http://10.0.0.1:2112/metrics ,")
	if err != nil || len(got) != 2 {
		t.Fatalf("%v %v", got, err)
	}
	for _, bad := range []string{"hubble:9965", "ftp://x/metrics", "dns+https://x:1/metrics"} {
		if _, err := ParseTargets(bad); err == nil {
			t.Errorf("%q: want error", bad)
		}
	}
}

func TestParseSeverities(t *testing.T) {
	got, err := ParseSeverities("launchpad-shell-exec=critical, launchpad-custom=low")
	if err != nil || got["launchpad-shell-exec"] != "critical" || got["launchpad-custom"] != "low" {
		t.Fatalf("%v %v", got, err)
	}
	for _, bad := range []string{"launchpad-x=urgent", "other=high", "launchpad-x"} {
		if _, err := ParseSeverities(bad); err == nil {
			t.Errorf("%q: want error", bad)
		}
	}
}

// exporter serves a metrics page whose text can change between scrapes.
type exporter struct {
	mu   sync.Mutex
	text string
}

func (e *exporter) set(text string) { e.mu.Lock(); e.text = text; e.mu.Unlock() }

func (e *exporter) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	e.mu.Lock()
	defer e.mu.Unlock()
	_, _ = io.WriteString(w, e.text)
}

func TestMonitorScrapesThroughHeadlessService(t *testing.T) {
	tetragon := &exporter{}
	srv := httptest.NewServer(tetragon)
	defer srv.Close()
	u, _ := url.Parse(srv.URL)
	m, err := NewMonitor(Config{
		Findings:        true,
		Window:          time.Hour,
		TetragonTargets: []string{"dns+http://tetragon-metrics.kube-system.svc:" + u.Port() + "/metrics"},
		Severities:      map[string]string{"launchpad-custom": "low"},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	m.findings.(*scrapeReader).scraper.Lookup = func(_ context.Context, host string) ([]string, error) {
		if host != "tetragon-metrics.kube-system.svc" {
			return nil, fmt.Errorf("unexpected host %s", host)
		}
		return []string{"127.0.0.1"}, nil
	}
	line := func(policy string, n int) string {
		return fmt.Sprintf("tetragon_policy_events_total{binary=\"/bin/sh\",hook=\"kprobe:x\",namespace=\"shop-stage\",pod=\"web-1\",policy=%q,workload=\"web\"} %d\n", policy, n)
	}
	now := time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC)
	tetragon.set(line("launchpad-shell-exec", 4))
	first := m.Observe(context.Background(), now, []string{"shop-stage", "shop-prod"})
	if f := first["shop-stage"].Runtime.Findings; f == nil || f.High != 0 || f.CoverageHours != 0 {
		t.Fatalf("baseline findings %+v", f)
	}
	tetragon.set(line("launchpad-shell-exec", 6) + line("launchpad-crypto-mining", 1) + line("launchpad-custom", 3))
	second := m.Observe(context.Background(), now.Add(30*time.Second), []string{"shop-stage", "shop-prod"})
	f := second["shop-stage"].Runtime.Findings
	if f.Critical != 1 || f.High != 2 || f.Low != 3 || f.Medium != 0 {
		t.Fatalf("findings %+v", f)
	}
	if f.Rules[0].Policy != "launchpad-crypto-mining" || f.Rules[0].LastSeenAt == nil || f.CoverageHours != 0.01 {
		t.Fatalf("rules %+v coverage %v", f.Rules, f.CoverageHours)
	}
	if p := second["shop-prod"].Runtime.Findings; p == nil || p.Critical+p.High+p.Medium+p.Low != 0 {
		t.Fatalf("prod findings %+v", p)
	}
	if second["shop-stage"].Traffic != nil || second["shop-stage"].Runtime.PolicyDrops != nil {
		t.Fatalf("disabled signals reported")
	}

	// An unreachable exporter leaves runtime out rather than reporting zero.
	srv.Close()
	third := m.Observe(context.Background(), now.Add(time.Minute), []string{"shop-stage"})
	if third["shop-stage"].Runtime != nil {
		t.Fatalf("runtime reported while the exporter was down: %+v", third["shop-stage"].Runtime)
	}
}

func TestMonitorQueriesPrometheus(t *testing.T) {
	var queries []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/query" || r.Header.Get("Authorization") != "Bearer secret-token" {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		_ = r.ParseForm()
		q := r.Form.Get("query")
		queries = append(queries, q)
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasPrefix(q, "max_over_time") && strings.Contains(q, "nginx"):
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"exported_namespace":"shop-prod","namespace":"ingress"},"value":[1765152000,"1765150200"]}]}}`)
		case strings.Contains(q, "nginx"):
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"exported_namespace":"shop-prod","namespace":"ingress"},"value":[1765152000,"41.7"]}]}}`)
		case strings.HasPrefix(q, "max_over_time"):
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[]}}`)
		case strings.Contains(q, "hubble_drop_total"):
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"source_namespace":"shop-prod","destination_namespace":""},"value":[1765152000,"6"]}]}}`)
		default:
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"policy":"launchpad-privilege-escalation","namespace":"shop-prod"},"value":[1765152000,"1.0000001"]}]}}`)
		}
	}))
	defer srv.Close()
	m, err := NewMonitor(Config{
		TrafficSource: SourceIngressNginx,
		Findings:      true,
		PolicyDrops:   true,
		Window:        48 * time.Hour,
		Prometheus:    &PromAPI{BaseURL: srv.URL, Token: func() (string, error) { return "secret-token", nil }},
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	got := m.Observe(context.Background(), time.Unix(1765152000, 0), []string{"shop-prod"})["shop-prod"]
	if got.Traffic == nil || got.Traffic.Source != "ingress-nginx" || *got.Traffic.Requests24h != 42 ||
		!got.Traffic.LastRequestAt.Equal(time.Unix(1765150200, 0)) {
		t.Fatalf("traffic %+v", got.Traffic)
	}
	r := got.Runtime
	if r.WindowHours != 48 || r.Findings.High != 1 || r.Findings.CoverageHours != 48 || r.PolicyDrops.Egress != 6 || r.PolicyDrops.Ingress != 0 {
		t.Fatalf("runtime %+v findings %+v drops %+v", r, r.Findings, r.PolicyDrops)
	}
	want := `sum by (namespace, exported_namespace) (increase(nginx_ingress_controller_requests[24h]))`
	if queries[0] != want {
		t.Fatalf("query %q", queries[0])
	}
	if !strings.Contains(strings.Join(queries, "\n"), `tetragon_policy_events_total{policy=~"launchpad-.+"}[48h]`) {
		t.Fatalf("queries %v", queries)
	}
}

func TestParseQueryResponseErrors(t *testing.T) {
	if _, err := ParseQueryResponse(strings.NewReader(`{"status":"error","errorType":"bad_data","error":"parse error"}`), 400); err == nil || !strings.Contains(err.Error(), "parse error") {
		t.Fatalf("%v", err)
	}
	if _, err := ParseQueryResponse(strings.NewReader(`{"status":"success","data":{"resultType":"matrix","result":[]}}`), 200); err == nil {
		t.Fatal("matrix accepted")
	}
}

func TestNewMonitorValidates(t *testing.T) {
	if m, err := NewMonitor(Config{}, nil); m != nil || err != nil {
		t.Fatalf("nothing enabled: %v %v", m, err)
	}
	if _, err := NewMonitor(Config{TrafficSource: "envoy"}, nil); err == nil {
		t.Fatal("unknown source accepted")
	}
	if _, err := NewMonitor(Config{TrafficSource: SourceTraefik}, nil); err == nil {
		t.Fatal("traefik without a URL accepted")
	}
}
