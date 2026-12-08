package status

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/flows"
	lpruntime "github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/runtime"
)

var update = flag.Bool("update", false, "rewrite testdata/report.json")

// The TypeScript schema test in packages/deploy parses this same file, so the
// Go report and ClusterStatusReport cannot drift apart.
func TestReportJSONFixture(t *testing.T) {
	at := func(s string) *time.Time {
		v, err := time.Parse(time.RFC3339, s)
		if err != nil {
			t.Fatal(err)
		}
		return &v
	}
	n := int64(1234)
	report := Report{
		Cluster: "rke2-dev", AgentVersion: "dev", ObservedAt: *at("2026-12-08T04:00:00Z"),
		Environments: []Environment{{
			Namespace: "shop-stage", Project: "shop", Tier: "stage", Phase: PhaseReady,
			URLs: map[string]string{"web": "https://web-shop-stage.apps.example.internal/"},
			Services: []Service{{
				Name: "web", Image: "ghcr.io/example/web@sha256:abc", DesiredReplicas: 2, ReadyReplicas: 2, Ready: true,
				RunningSince: at("2026-12-06T10:00:00Z"),
			}},
			Dependencies: []Dependency{{Name: "db", Kind: "postgres", Ready: true, Message: "Cluster in healthy state"}},
			Traffic:      &lpruntime.Traffic{Source: "hubble", LastRequestAt: at("2026-12-08T03:58:00Z"), Requests24h: &n},
			Runtime: &lpruntime.Runtime{
				WindowHours: 24,
				Findings: &lpruntime.Findings{
					Source: "tetragon", CoverageHours: 24, High: 2, Low: 5,
					Rules: []lpruntime.Rule{
						{Policy: "launchpad-shell-exec", Severity: "high", Count: 2, LastSeenAt: at("2026-12-07T22:10:00Z")},
						{Policy: "launchpad-public-egress", Severity: "low", Count: 5},
					},
				},
				PolicyDrops: &lpruntime.PolicyDrops{Source: "hubble", CoverageHours: 24, Ingress: 0, Egress: 3},
			},
			Connections: &flows.Connections{
				Source: "hubble-relay", CoverageHours: 24, Live: true,
				Items: []flows.Connection{
					{
						From:     flows.Peer{Kind: "workload", Namespace: "kube-system", Name: "traefik"},
						To:       flows.Peer{Kind: "workload", Namespace: "shop-stage", Name: "web"},
						Protocol: "TCP", Port: 8080, L7: "http", Flows: 900,
						HTTP:        &flows.HTTPStats{Requests: 900, Errors4xx: 12, Errors5xx: 1, Methods: []string{"GET", "POST"}, Protocol: "HTTP/1.1"},
						FirstSeenAt: *at("2026-12-07T04:00:00Z"), LastSeenAt: *at("2026-12-08T03:58:00Z"),
					},
					{
						From:     flows.Peer{Kind: "workload", Namespace: "shop-stage", Name: "web"},
						To:       flows.Peer{Kind: "external", Name: "api.payments.example", IP: "203.0.113.10", Names: []string{"api.payments.example"}},
						Protocol: "TCP", Port: 443, Flows: 40, Dropped: 2,
						FirstSeenAt: *at("2026-12-07T05:00:00Z"), LastSeenAt: *at("2026-12-08T03:50:00Z"),
					},
				},
			},
		}},
	}
	got, err := json.MarshalIndent(report, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	got = append(got, '\n')
	path := filepath.Join("testdata", "report.json")
	if *update {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("report JSON changed; run go test ./internal/status -update and check packages/deploy still parses it\n%s", got)
	}
}
