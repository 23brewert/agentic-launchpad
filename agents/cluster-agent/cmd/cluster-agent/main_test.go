package main

import (
	"strings"
	"testing"
	"time"
)

func TestRuntimeMonitorConfig(t *testing.T) {
	m, err := runtimeMonitor(nil, 30*time.Second)
	if err != nil || m != nil {
		t.Fatalf("off by default: %v %v", m, err)
	}

	t.Setenv("LAUNCHPAD_TRAFFIC_SOURCE", "hubble")
	t.Setenv("LAUNCHPAD_RUNTIME_SOURCES", "tetragon, hubble-drops")
	t.Setenv("LAUNCHPAD_RUNTIME_WINDOW", "48h")
	t.Setenv("LAUNCHPAD_RUNTIME_SEVERITIES", "launchpad-network-tool-exec=high")
	m, err = runtimeMonitor(nil, 30*time.Second)
	if err != nil || m == nil {
		t.Fatalf("enabled: %v %v", m, err)
	}
	if m.Window != 48*time.Hour || m.Severity("launchpad-network-tool-exec") != "high" || m.Severity("launchpad-shell-exec") != "high" {
		t.Fatalf("monitor %+v", m)
	}

	for env, value := range map[string]string{
		"LAUNCHPAD_RUNTIME_SOURCES":    "falco",
		"LAUNCHPAD_RUNTIME_WINDOW":     "10m",
		"LAUNCHPAD_RUNTIME_SEVERITIES": "launchpad-x=urgent",
		"LAUNCHPAD_HUBBLE_METRICS_URL": "hubble:9965",
		"LAUNCHPAD_PROMETHEUS_URL":     "prometheus",
	} {
		t.Run(env, func(t *testing.T) {
			t.Setenv(env, value)
			if _, err := runtimeMonitor(nil, 30*time.Second); err == nil || !strings.Contains(err.Error(), env) {
				t.Fatalf("%s=%s: %v", env, value, err)
			}
		})
	}

	// Ingress sources need somewhere to read from.
	t.Setenv("LAUNCHPAD_TRAFFIC_SOURCE", "traefik")
	if _, err := runtimeMonitor(nil, 30*time.Second); err == nil {
		t.Fatal("traefik without a metrics URL accepted")
	}
	t.Setenv("LAUNCHPAD_INGRESS_METRICS_URL", "dns+http://traefik-metrics.kube-system.svc:9100/metrics")
	if _, err := runtimeMonitor(nil, 30*time.Second); err != nil {
		t.Fatal(err)
	}
}
