// Command cluster-agent runs inside each managed cluster. Every sync it
// creates the secrets that Launchpad environments ask for, then reports the
// state of every environment to the control plane.
//
// Configuration (environment variables):
//
//	LAUNCHPAD_CLUSTER_NAME      required; the cluster's name in Launchpad and Fleet
//	LAUNCHPAD_API_URL           control plane base URL; when unset, reports are logged only
//	LAUNCHPAD_AGENT_TOKEN_FILE  file holding the agent's bearer token
//	LAUNCHPAD_SYNC_INTERVAL     time between syncs, default 30s
//	KUBECONFIG                  only when running outside the cluster
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/report"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/secrets"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/status"
	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/version"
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

	var sender *report.Client
	if base := os.Getenv("LAUNCHPAD_API_URL"); base != "" {
		sender = &report.Client{BaseURL: base, Cluster: cluster}
		if file := os.Getenv("LAUNCHPAD_AGENT_TOKEN_FILE"); file != "" {
			sender.Token = func() (string, error) {
				b, err := os.ReadFile(file)
				return strings.TrimSpace(string(b)), err
			}
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	log.Info("cluster agent started", "version", version.Version, "cluster", cluster, "interval", interval.String(), "reporting", sender != nil)

	for {
		syncErr := sync(ctx, log, client, collector, sender, cluster, printJSON)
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

func sync(ctx context.Context, log *slog.Logger, client kubernetes.Interface, collector *status.Collector, sender *report.Client, cluster string, printJSON bool) error {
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
	if printJSON {
		if err := json.NewEncoder(os.Stdout).Encode(rep); err != nil {
			return err
		}
	}
	if sender != nil {
		if err := sender.Send(ctx, rep); err != nil {
			log.Warn("sending status", "error", err)
			return err
		}
	}
	log.Info("sync complete", "environments", len(rep.Environments), "secretsCreated", len(res.Created))
	return errors.Join(res.Errors...)
}
