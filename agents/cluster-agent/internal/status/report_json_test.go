package status

import (
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/capacity"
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
			Secrets: []SecretStatus{
				{Name: "db-credentials", Ready: true, Reason: "SecretSynced"},
				{Name: "stripe", Ready: false, Reason: "SecretSyncedError", Message: "key shop/stage/stripe not found"},
			},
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
	used := int64(5200)
	usedMem := int64(20 << 30)
	avail := int64(400 << 30)
	backend := int64(900 << 30)
	usedDisk := int64(120 << 30)
	report.Capacity = &capacity.Capacity{
		ObservedAt: *at("2026-12-08T04:00:00Z"), Source: "metrics-server", PoolLabel: "node.kubernetes.io/pool,node-role.kubernetes.io/*",
		Totals: capacity.Resources{
			"cpu":    {Capacity: 24000, Allocatable: 23400, Requested: 14000, Limits: 20000, Used: &used},
			"memory": {Capacity: 96 << 30, Allocatable: 94 << 30, Requested: 60 << 30, Limits: 80 << 30, Used: &usedMem},
			"pods":   {Capacity: 330, Allocatable: 330, Requested: 92},
		},
		Nodes: []capacity.Node{{
			Name: "worker-1", Pool: "workers", Ready: true, Schedulable: true, Pressure: []string{}, KubeletVersion: "v1.35.1+rke2r1", Pods: 31,
			Resources: capacity.Resources{"cpu": {Capacity: 8000, Allocatable: 7800, Requested: 4700, Limits: 6000, Used: &used}},
		}},
		Pools: []capacity.Pool{{
			Name: "workers", Nodes: 3, ReadyNodes: 3, CordonedNodes: 0,
			Resources:   capacity.Resources{"cpu": {Capacity: 24000, Allocatable: 23400, Requested: 14000, Limits: 20000, Used: &used}},
			LargestNode: map[string]int64{"cpu": 7800, "memory": 31 << 30, "pods": 110},
		}},
		StorageClasses: []capacity.StorageClass{{
			Name: "longhorn", Provisioner: "driver.longhorn.io", Default: true, Claims: 6, PendingClaims: 0,
			Requested: 200 << 30, Bound: 200 << 30, Available: &avail, BackendCapacity: &backend, Used: &usedDisk, BackendSource: "longhorn",
		}},
		Quota: []capacity.TierQuota{{Tier: "stage", Environments: 1, Asleep: 0, Hard: map[string]int64{"cpu": 8000, "memory": 16 << 30, "pods": 60, "storage": 200 << 30}}},
		Pending: capacity.Pending{Total: 1, ByReason: map[string]int{"insufficient-cpu": 1}, ByNamespace: map[string]int{"shop-stage": 1}},
	}
	report.Components = &capacity.Health{
		ObservedAt: *at("2026-12-08T04:00:00Z"), KubernetesVersion: "v1.35.1+rke2r1", Distribution: "rke2",
		Components: []capacity.Component{
			{Name: "fleet-agent", Namespace: "cattle-fleet-system", Installed: true, Ready: true, Version: "v0.14.1"},
			{Name: "cert-manager", Namespace: "cert-manager", Installed: true, Ready: false, Version: "v1.19.2", Message: "1 certificates not ready: shop-stage/web-tls"},
			{Name: "tetragon", Installed: false, Ready: false},
		},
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
