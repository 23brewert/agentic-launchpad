// Package health serves the agent's liveness, readiness and Prometheus
// metrics. It listens on a separate port that carries no data from the
// cluster: only the agent's own counters.
package health

import (
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"
)

// State records what the sync loop did. It is safe for concurrent use.
type State struct {
	mu            sync.Mutex
	version       string
	interval      time.Duration
	reporting     bool
	started       time.Time
	lastSync      time.Time
	lastSyncOK    time.Time
	lastReportOK  time.Time
	lastCapacity  time.Time
	syncs         uint64
	syncErrors    uint64
	reportErrors  uint64
	environments  int
	compatibility string
	now           func() time.Time
}

// New returns the state for an agent that syncs every interval. reporting is
// false when the agent only logs (no LAUNCHPAD_API_URL).
func New(version string, interval time.Duration, reporting bool, now func() time.Time) *State {
	if now == nil {
		now = time.Now
	}
	return &State{version: version, interval: interval, reporting: reporting, started: now(), now: now}
}

// Synced records the end of one sync.
func (s *State) Synced(err error, reportErr error, environments int, compatibility string, capacitySent bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.now()
	s.lastSync = t
	s.syncs++
	s.environments = environments
	if err != nil {
		s.syncErrors++
	} else {
		s.lastSyncOK = t
	}
	if s.reporting {
		if reportErr != nil {
			s.reportErrors++
		} else if err == nil {
			s.lastReportOK = t
			if compatibility != "" {
				s.compatibility = compatibility
			}
			if capacitySent {
				s.lastCapacity = t
			}
		}
	}
}

// stale is how long without progress before a probe fails: three intervals,
// at least two minutes, so one slow sync never restarts the pod.
func (s *State) stale() time.Duration {
	return max(3*s.interval, 2*time.Minute)
}

// Live reports whether the sync loop is still turning.
func (s *State) Live() (bool, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	last := s.lastSync
	if last.IsZero() {
		last = s.started
	}
	if age := s.now().Sub(last); age > s.stale() {
		return false, fmt.Sprintf("no sync for %s", age.Round(time.Second))
	}
	return true, "ok"
}

// Ready reports whether the agent has delivered a report recently (or, when
// it only logs, synced recently).
func (s *State) Ready() (bool, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	last := s.lastSyncOK
	if s.reporting {
		last = s.lastReportOK
	}
	if last.IsZero() {
		return false, "no successful report yet"
	}
	if age := s.now().Sub(last); age > s.stale() {
		return false, fmt.Sprintf("last successful report %s ago", age.Round(time.Second))
	}
	return true, "ok"
}

// Handler serves /healthz, /readyz and /metrics.
func (s *State) Handler() http.Handler {
	mux := http.NewServeMux()
	probe := func(check func() (bool, string)) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			ok, msg := check()
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			if !ok {
				w.WriteHeader(http.StatusServiceUnavailable)
			}
			fmt.Fprintln(w, msg)
		}
	}
	mux.HandleFunc("GET /healthz", probe(s.Live))
	mux.HandleFunc("GET /readyz", probe(s.Ready))
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		_, _ = w.Write([]byte(s.Metrics()))
	})
	return mux
}

func seconds(t time.Time) float64 {
	if t.IsZero() {
		return 0
	}
	return float64(t.UnixMilli()) / 1000
}

// Metrics renders the Prometheus text exposition.
func (s *State) Metrics() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var b strings.Builder
	metric := func(name, help, kind string, value float64, labels string) {
		fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s %s\n%s%s %g\n", name, help, name, kind, name, labels, value)
	}
	compat := s.compatibility
	if compat == "" {
		compat = "unknown"
	}
	metric("launchpad_agent_info", "Agent version and its compatibility with the control plane.", "gauge", 1,
		fmt.Sprintf(`{version=%q,compatibility=%q}`, s.version, compat))
	metric("launchpad_agent_syncs_total", "Syncs run.", "counter", float64(s.syncs), "")
	metric("launchpad_agent_sync_errors_total", "Syncs that failed.", "counter", float64(s.syncErrors), "")
	metric("launchpad_agent_report_errors_total", "Reports the control plane did not accept.", "counter", float64(s.reportErrors), "")
	metric("launchpad_agent_last_sync_timestamp_seconds", "When the last sync finished.", "gauge", seconds(s.lastSync), "")
	metric("launchpad_agent_last_report_success_timestamp_seconds", "When the control plane last accepted a report.", "gauge", seconds(s.lastReportOK), "")
	metric("launchpad_agent_last_capacity_timestamp_seconds", "When capacity was last reported.", "gauge", seconds(s.lastCapacity), "")
	metric("launchpad_agent_environments", "Launchpad environments on this cluster.", "gauge", float64(s.environments), "")
	return b.String()
}
