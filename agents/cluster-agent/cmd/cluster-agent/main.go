// Command cluster-agent runs inside each managed cluster. Every sync it
// creates the secrets that Launchpad environments ask for, then reports the
// state of every environment to the control plane.
//
// Configuration (environment variables):
//
//	LAUNCHPAD_CLUSTER_NAME      required; the cluster's name in Launchpad and Fleet
//	LAUNCHPAD_API_URL           control plane base URL; when unset, reports are logged only
//	LAUNCHPAD_CA_DIR            extra PEM CA certificates to trust for LAUNCHPAD_API_URL (default /etc/launchpad/ca)
//	LAUNCHPAD_AGENT_TOKEN_FILE  file holding the agent's bearer token
//	LAUNCHPAD_SYNC_INTERVAL     time between syncs, default 30s
//	LAUNCHPAD_LOGS              "off" stops the agent from reading pod logs for the control plane
//	LAUNCHPAD_SELF_UPGRADE      "off" stops upgrades from the Clusters page (docs/upgrading.md)
//	LAUNCHPAD_UPGRADE_REPOSITORIES  comma list of image repositories an upgrade may move to besides the current one
//	LAUNCHPAD_AGENT_DEPLOYMENT  this agent's Deployment, default cluster-agent (container "agent")
//	KUBECONFIG                  only when running outside the cluster
//
// Runtime monitoring (all optional, see docs/runtime.md):
//
//	LAUNCHPAD_TRAFFIC_SOURCE              hubble, traefik or ingress-nginx; empty turns traffic off
//	LAUNCHPAD_TRAFFIC_INGRESS_NAMESPACES  for hubble: count flows from these namespaces only, default kube-system
//	LAUNCHPAD_RUNTIME_SOURCES             comma list of tetragon (findings) and hubble-drops (policy denials)
//	LAUNCHPAD_RUNTIME_WINDOW              window for findings and drops, default 24h
//	LAUNCHPAD_RUNTIME_SEVERITIES          overrides such as launchpad-shell-exec=critical
//	LAUNCHPAD_PROMETHEUS_URL              query this Prometheus instead of scraping exporters
//	LAUNCHPAD_PROMETHEUS_TOKEN_FILE       bearer token for it
//	LAUNCHPAD_HUBBLE_METRICS_URL          default dns+http://hubble-metrics.kube-system.svc:9965/metrics
//	LAUNCHPAD_TETRAGON_METRICS_URL        default dns+http://tetragon-metrics.kube-system.svc:2112/metrics
//	LAUNCHPAD_INGRESS_METRICS_URL         ingress controller metrics, for traefik or ingress-nginx
//
// Capacity and component health (see docs/capacity.md):
//
//	LAUNCHPAD_CAPACITY_INTERVAL           how often capacity and components are reported, default 5m
//	LAUNCHPAD_NODE_POOL_LABELS            node labels naming a node's pool, tried in order,
//	                                      default node.kubernetes.io/pool,node-role.kubernetes.io/*
//	LAUNCHPAD_COMPONENTS                  probe locations, for example cert-manager=security/cert-manager
//	LAUNCHPAD_HEALTH_ADDR                 address for /healthz, /readyz and /metrics, default :8080; "off" disables
//
// Connection map (optional, see docs/runtime.md):
//
//	LAUNCHPAD_FLOW_SOURCE                 hubble-relay turns it on
//	LAUNCHPAD_HUBBLE_RELAY_ADDR           default hubble-relay.kube-system.svc:80
//	LAUNCHPAD_HUBBLE_RELAY_CA_FILE        CA bundle; set it when Hubble Relay serves TLS
//	LAUNCHPAD_HUBBLE_RELAY_SERVER_NAME    TLS server name, default the address host
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/capacity"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/flows"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/health"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/logs"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/report"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/rollout"
	lpruntime "github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/runtime"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/secrets"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/status"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/upgrade"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/version"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/work"
)

func main() {
	once := flag.Bool("once", false, "run one sync and exit")
	printJSON := flag.Bool("print", false, "print each report as JSON to stdout")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version.String())
		return
	}
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	if err := run(log, *once, *printJSON); err != nil {
		log.Error("cluster agent stopped", "error", err)
		os.Exit(1)
	}
}

func restConfig() (*rest.Config, error) {
	if cfg, err := rest.InClusterConfig(); err == nil {
		return cfg, nil
	}
	rules := clientcmd.NewDefaultClientConfigLoadingRules()
	return clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, nil).ClientConfig()
}

func run(log *slog.Logger, once, printJSON bool) error {
	cluster := os.Getenv("LAUNCHPAD_CLUSTER_NAME")
	if cluster == "" {
		return errors.New("LAUNCHPAD_CLUSTER_NAME is required")
	}
	interval := 30 * time.Second
	if v := os.Getenv("LAUNCHPAD_SYNC_INTERVAL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d < time.Second {
			return fmt.Errorf("LAUNCHPAD_SYNC_INTERVAL %q is not a duration of at least 1s", v)
		}
		interval = d
	}
	cfg, err := restConfig()
	if err != nil {
		return fmt.Errorf("loading Kubernetes config: %w", err)
	}
	cfg.UserAgent = "launchpad-cluster-agent/" + version.Version
	client, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return err
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return err
	}
	collector := &status.Collector{Client: client, Dynamic: dyn}
	monitor, err := runtimeMonitor(log, interval)
	if err != nil {
		return err
	}
	if monitor != nil {
		collector.Signals = monitor.Observe
	}

	var sender *report.Client
	if base := os.Getenv("LAUNCHPAD_API_URL"); base != "" {
		httpClient, caFiles, err := report.HTTPClient(envOr("LAUNCHPAD_CA_DIR", report.DefaultCADir))
		if err != nil {
			return err
		}
		if len(caFiles) > 0 {
			log.Info("trusting extra CA certificates", "files", caFiles)
		}
		sender = &report.Client{BaseURL: base, Cluster: cluster, HTTP: httpClient}
		if file := os.Getenv("LAUNCHPAD_AGENT_TOKEN_FILE"); file != "" {
			sender.Token = func() (string, error) {
				b, err := os.ReadFile(file)
				return strings.TrimSpace(string(b)), err
			}
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	capCfg, err := capacityConfig(client, dyn)
	if err != nil {
		return err
	}
	state := health.New(version.Version, interval, sender != nil, nil)
	if addr := envOr("LAUNCHPAD_HEALTH_ADDR", ":8080"); addr != "off" && !once {
		srv := &http.Server{Addr: addr, Handler: state.Handler(), ReadHeaderTimeout: 5 * time.Second}
		go func() {
			if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
				log.Error("health server stopped", "error", err)
			}
		}()
		defer srv.Close()
	}
	flowCfg, err := flowConfig()
	if err != nil {
		return err
	}
	if flowCfg != nil {
		agg := flows.NewAggregator()
		go flows.Stream(ctx, *flowCfg, agg, log)
		collector.Connections = agg.Snapshot
	}
	logsOn := !strings.EqualFold(os.Getenv("LAUNCHPAD_LOGS"), "off")
	upgradeOn := !strings.EqualFold(os.Getenv("LAUNCHPAD_SELF_UPGRADE"), "off")
	if sender != nil && !once {
		handlers := map[string]work.Handler{}
		if logsOn {
			handlers["logs"] = (&logs.Reader{Client: client}).Handle
		}
		if upgradeOn {
			handlers["upgrade"] = (&upgrade.Upgrader{
				Client:       client,
				Namespace:    ownNamespace(),
				Deployment:   envOr("LAUNCHPAD_AGENT_DEPLOYMENT", "cluster-agent"),
				Container:    "agent",
				Current:      version.Version,
				Repositories: splitList(os.Getenv("LAUNCHPAD_UPGRADE_REPOSITORIES")),
			}).Handle
		}
		handlers["rollout"] = (&rollout.Controller{Client: client, Dynamic: dyn}).Handle
		poller := &work.Poller{Client: sender, Handlers: handlers, Log: log}
		go poller.Run(ctx)
	}
	log.Info("cluster agent started", "version", version.Version, "cluster", cluster, "interval", interval.String(), "reporting", sender != nil, "runtimeMonitoring", monitor != nil, "connectionMap", flowCfg != nil, "logs", logsOn && sender != nil, "selfUpgrade", upgradeOn && sender != nil)

	for {
		syncErr := sync(ctx, log, client, collector, capCfg, state, sender, cluster, printJSON)
		if once {
			return syncErr
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(interval):
		}
	}
}

// flowConfig reads the optional connection map settings; nil when it is off.
func flowConfig() (*flows.RelayConfig, error) {
	switch src := strings.TrimSpace(os.Getenv("LAUNCHPAD_FLOW_SOURCE")); src {
	case "":
		return nil, nil
	case "hubble-relay":
	default:
		return nil, fmt.Errorf("LAUNCHPAD_FLOW_SOURCE: unknown source %q (use hubble-relay)", src)
	}
	cfg := &flows.RelayConfig{
		Addr:       envOr("LAUNCHPAD_HUBBLE_RELAY_ADDR", flows.DefaultRelayAddr),
		CAFile:     strings.TrimSpace(os.Getenv("LAUNCHPAD_HUBBLE_RELAY_CA_FILE")),
		ServerName: strings.TrimSpace(os.Getenv("LAUNCHPAD_HUBBLE_RELAY_SERVER_NAME")),
	}
	if cfg.ServerName == "" {
		if host, _, err := net.SplitHostPort(cfg.Addr); err == nil {
			cfg.ServerName = host
		}
	}
	return cfg, nil
}

// Defaults point at the headless Services in deploy/runtime and the Cilium chart.
const (
	defaultHubbleMetrics   = "dns+http://hubble-metrics.kube-system.svc:9965/metrics"
	defaultTetragonMetrics = "dns+http://tetragon-metrics.kube-system.svc:2112/metrics"
)

func envOr(name, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(name)); v != "" {
		return v
	}
	return fallback
}

func splitList(s string) []string {
	var out []string
	for _, part := range strings.Split(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}

// runtimeMonitor builds the optional traffic and runtime monitor from the
// environment. It returns nil when nothing is enabled.
func runtimeMonitor(log *slog.Logger, interval time.Duration) (*lpruntime.Monitor, error) {
	cfg := lpruntime.Config{
		TrafficSource:     strings.TrimSpace(os.Getenv("LAUNCHPAD_TRAFFIC_SOURCE")),
		IngressNamespaces: splitList(envOr("LAUNCHPAD_TRAFFIC_INGRESS_NAMESPACES", "kube-system")),
		MaxGap:            max(3*interval, time.Minute),
	}
	for _, src := range splitList(os.Getenv("LAUNCHPAD_RUNTIME_SOURCES")) {
		switch src {
		case "tetragon":
			cfg.Findings = true
		case "hubble-drops":
			cfg.PolicyDrops = true
		default:
			return nil, fmt.Errorf("LAUNCHPAD_RUNTIME_SOURCES: unknown source %q (use tetragon, hubble-drops)", src)
		}
	}
	if v := os.Getenv("LAUNCHPAD_RUNTIME_WINDOW"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d < time.Hour || d > 30*24*time.Hour {
			return nil, fmt.Errorf("LAUNCHPAD_RUNTIME_WINDOW %q must be a duration between 1h and 720h", v)
		}
		cfg.Window = d
	}
	sev, err := lpruntime.ParseSeverities(os.Getenv("LAUNCHPAD_RUNTIME_SEVERITIES"))
	if err != nil {
		return nil, fmt.Errorf("LAUNCHPAD_RUNTIME_SEVERITIES: %w", err)
	}
	cfg.Severities = sev
	if base := os.Getenv("LAUNCHPAD_PROMETHEUS_URL"); base != "" {
		if _, err := lpruntime.ParseTargets(base); err != nil {
			return nil, fmt.Errorf("LAUNCHPAD_PROMETHEUS_URL: %w", err)
		}
		cfg.Prometheus = &lpruntime.PromAPI{BaseURL: base}
		if file := os.Getenv("LAUNCHPAD_PROMETHEUS_TOKEN_FILE"); file != "" {
			cfg.Prometheus.Token = func() (string, error) {
				b, err := os.ReadFile(file)
				return strings.TrimSpace(string(b)), err
			}
		}
	}
	for _, t := range []struct {
		env, fallback string
		into          *[]string
	}{
		{"LAUNCHPAD_HUBBLE_METRICS_URL", defaultHubbleMetrics, &cfg.HubbleTargets},
		{"LAUNCHPAD_TETRAGON_METRICS_URL", defaultTetragonMetrics, &cfg.TetragonTargets},
		{"LAUNCHPAD_INGRESS_METRICS_URL", "", &cfg.IngressTargets},
	} {
		targets, err := lpruntime.ParseTargets(envOr(t.env, t.fallback))
		if err != nil {
			return nil, fmt.Errorf("%s: %w", t.env, err)
		}
		*t.into = targets
	}
	return lpruntime.NewMonitor(cfg, log)
}

// capacityLoop holds the capacity collector and when it last reported.
type capacityLoop struct {
	collector *capacity.Collector
	probes    []capacity.Probe
	interval  time.Duration
	last      time.Time
}

func capacityConfig(client kubernetes.Interface, dyn dynamic.Interface) (*capacityLoop, error) {
	interval := 5 * time.Minute
	if v := os.Getenv("LAUNCHPAD_CAPACITY_INTERVAL"); v != "" {
		d, err := time.ParseDuration(v)
		if err != nil || d < 30*time.Second {
			return nil, fmt.Errorf("LAUNCHPAD_CAPACITY_INTERVAL %q is not a duration of at least 30s", v)
		}
		interval = d
	}
	probes, err := capacity.ParseProbeOverrides(os.Getenv("LAUNCHPAD_COMPONENTS"), capacity.DefaultProbes)
	if err != nil {
		return nil, fmt.Errorf("LAUNCHPAD_COMPONENTS: %w", err)
	}
	c := &capacity.Collector{Client: client, Dynamic: dyn, PoolLabels: splitList(os.Getenv("LAUNCHPAD_NODE_POOL_LABELS"))}
	if base := os.Getenv("LAUNCHPAD_PROMETHEUS_URL"); base != "" {
		api := &lpruntime.PromAPI{BaseURL: base}
		if file := os.Getenv("LAUNCHPAD_PROMETHEUS_TOKEN_FILE"); file != "" {
			api.Token = func() (string, error) {
				b, err := os.ReadFile(file)
				return strings.TrimSpace(string(b)), err
			}
		}
		c.Prometheus = promVector{api}
	}
	return &capacityLoop{collector: c, probes: probes, interval: interval}, nil
}

// promVector adapts the runtime monitor's Prometheus client.
type promVector struct{ api *lpruntime.PromAPI }

func (p promVector) Vector(ctx context.Context, query string) ([]capacity.Sample, error) {
	samples, err := p.api.Query(ctx, query, time.Time{})
	if err != nil {
		return nil, err
	}
	out := make([]capacity.Sample, len(samples))
	for i, s := range samples {
		out[i] = capacity.Sample{Labels: s.Labels, Value: s.Value}
	}
	return out, nil
}

// due reports whether this sync should carry capacity and components.
func (c *capacityLoop) due(now time.Time) bool {
	return c != nil && (c.last.IsZero() || now.Sub(c.last) >= c.interval)
}

func (c *capacityLoop) add(ctx context.Context, log *slog.Logger, rep *status.Report) {
	capReport, err := c.collector.Collect(ctx)
	if err != nil {
		log.Warn("collecting capacity", "error", err)
		return
	}
	for _, w := range capReport.Warnings {
		log.Warn("capacity", "warning", w)
	}
	provisioners := make([]string, 0, len(capReport.StorageClasses))
	for _, sc := range capReport.StorageClasses {
		provisioners = append(provisioners, sc.Provisioner)
	}
	comps, err := c.collector.Components(ctx, c.probes, provisioners)
	if err != nil {
		log.Warn("probing components", "error", err)
	}
	rep.Capacity, rep.Components = capReport, comps
}

func sync(ctx context.Context, log *slog.Logger, client kubernetes.Interface, collector *status.Collector, capLoop *capacityLoop, state *health.State, sender *report.Client, cluster string, printJSON bool) (syncErr error) {
	var reportErr error
	var compatibility string
	environments := 0
	capacitySent := false
	defer func() {
		if state != nil {
			state.Synced(syncErr, reportErr, environments, compatibility, capacitySent)
		}
	}()
	res := secrets.Reconcile(ctx, client)
	for _, id := range res.Created {
		log.Info("created generated secret", "secret", id)
	}
	for _, err := range res.Errors {
		log.Warn("generated secret", "error", err)
	}
	rep, err := collector.Collect(ctx, cluster, version.Version)
	if err != nil {
		log.Error("collecting status", "error", err)
		return err
	}
	environments = len(rep.Environments)
	withCapacity := capLoop.due(time.Now())
	if withCapacity {
		capLoop.add(ctx, log, rep)
	}
	if printJSON {
		if err := json.NewEncoder(os.Stdout).Encode(rep); err != nil {
			return err
		}
	}
	if sender != nil {
		answer, err := sender.Send(ctx, rep)
		if err != nil {
			reportErr = err
			log.Warn("sending status", "error", err)
			return err
		}
		compatibility = answer.Agent.Compatibility
		if withCapacity && rep.Capacity != nil {
			capLoop.last = time.Now()
			capacitySent = true
		}
		switch answer.Agent.Compatibility {
		case "outdated":
			log.Warn("this agent is older than the control plane supports; upgrade it (docs/upgrading.md)", "agentVersion", version.Version, "controlPlaneVersion", answer.Agent.ControlPlaneVersion)
		case "ahead":
			log.Warn("this agent is newer than the control plane; upgrade the control plane first (docs/upgrading.md)", "agentVersion", version.Version, "controlPlaneVersion", answer.Agent.ControlPlaneVersion)
		}
	}
	if sender == nil && withCapacity && rep.Capacity != nil {
		capLoop.last = time.Now()
	}
	log.Info("sync complete", "environments", len(rep.Environments), "secretsCreated", len(res.Created), "capacity", rep.Capacity != nil)
	return errors.Join(res.Errors...)
}

// ownNamespace is the namespace this pod runs in, from its service account.
func ownNamespace() string {
	if b, err := os.ReadFile("/var/run/secrets/kubernetes.io/serviceaccount/namespace"); err == nil && strings.TrimSpace(string(b)) != "" {
		return strings.TrimSpace(string(b))
	}
	return "launchpad-system"
}
