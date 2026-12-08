package runtime

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"sort"
	"strings"
	"time"
)

// Severities, highest first.
var Severities = []string{"critical", "high", "medium", "low"}

// DefaultSeverities rates the TracingPolicies shipped in deploy/runtime.
// Other launchpad-* policies are medium unless configured.
var DefaultSeverities = map[string]string{
	"launchpad-crypto-mining":         "critical",
	"launchpad-privilege-escalation":  "high",
	"launchpad-shell-exec":            "high",
	"launchpad-sensitive-file-write":  "high",
	"launchpad-cloud-metadata-access": "high",
	"launchpad-network-tool-exec":     "medium",
	"launchpad-public-egress":         "low",
}

// TrafficWindow is fixed: the status schema reports requests24h.
const TrafficWindow = 24 * time.Hour

// Traffic is the traffic block of an environment in the status report.
type Traffic struct {
	Source        string     `json:"source"`
	LastRequestAt *time.Time `json:"lastRequestAt,omitempty"`
	// Requests24h is absent until the source has covered a full day.
	Requests24h *int64 `json:"requests24h,omitempty"`
}

// Rule is the count of one detection rule in the window.
type Rule struct {
	Policy     string     `json:"policy"`
	Severity   string     `json:"severity"`
	Count      int64      `json:"count"`
	LastSeenAt *time.Time `json:"lastSeenAt,omitempty"`
}

// Findings summarizes Tetragon events for one environment.
type Findings struct {
	Source        string  `json:"source"`
	CoverageHours float64 `json:"coverageHours"`
	Critical      int64   `json:"critical"`
	High          int64   `json:"high"`
	Medium        int64   `json:"medium"`
	Low           int64   `json:"low"`
	Rules         []Rule  `json:"rules"`
}

// PolicyDrops counts flows that network policy denied.
type PolicyDrops struct {
	Source        string  `json:"source"`
	CoverageHours float64 `json:"coverageHours"`
	Ingress       int64   `json:"ingress"`
	Egress        int64   `json:"egress"`
}

// Runtime is the runtime block of an environment in the status report.
type Runtime struct {
	WindowHours float64      `json:"windowHours"`
	Findings    *Findings    `json:"findings,omitempty"`
	PolicyDrops *PolicyDrops `json:"policyDrops,omitempty"`
}

// EnvSignals is what the monitor adds to one environment.
type EnvSignals struct {
	Traffic *Traffic
	Runtime *Runtime
}

// reader yields an Observation for one signal, from Prometheus or a scrape.
type reader interface {
	read(ctx context.Context, now time.Time, known map[string]bool) (Observation, error)
}

type promReader struct {
	api    *PromAPI
	signal Signal
	window time.Duration
	last   bool // also ask for the last increase
}

func (r *promReader) read(ctx context.Context, now time.Time, known map[string]bool) (Observation, error) {
	obs := Observation{ByNamespace: map[string]*Counts{}, Coverage: r.window}
	samples, err := r.api.Query(ctx, IncreaseQuery(r.signal, r.window), now)
	if err != nil {
		return obs, err
	}
	var lastByKey []Sample
	if r.last {
		if lastByKey, err = r.api.Query(ctx, LastIncreaseQuery(r.signal, r.window), now); err != nil {
			return obs, err
		}
	}
	for _, s := range samples {
		for _, h := range r.signal.Classify(s.Labels, known) {
			counts(obs, h.Namespace).add(h.Key, s.Value, time.Time{})
		}
	}
	for _, s := range lastByKey {
		if s.Value <= 0 || math.IsNaN(s.Value) || math.IsInf(s.Value, 0) {
			continue
		}
		at := time.UnixMilli(int64(s.Value * 1000)).UTC()
		for _, h := range r.signal.Classify(s.Labels, known) {
			counts(obs, h.Namespace).seen(h.Key, at)
		}
	}
	return obs, nil
}

func counts(obs Observation, ns string) *Counts {
	c := obs.ByNamespace[ns]
	if c == nil {
		c = &Counts{}
		obs.ByNamespace[ns] = c
	}
	return c
}

type scrapeReader struct {
	scraper *Scraper
	signal  Signal
	tracker *Tracker
}

func (r *scrapeReader) read(ctx context.Context, now time.Time, known map[string]bool) (Observation, error) {
	samples, err := r.scraper.Scrape(ctx, map[string]bool{r.signal.Metric: true})
	if err != nil {
		r.tracker.Gap()
		return Observation{}, err
	}
	observed := make([]Observed, 0, len(samples))
	for _, s := range samples {
		if !r.signal.matches(s.Labels) {
			continue
		}
		observed = append(observed, Observed{Key: seriesKey(s.Name, s.Labels), Value: s.Value, Hits: r.signal.Classify(s.Labels, known)})
	}
	r.tracker.Observe(now, observed)
	return r.tracker.Result(now), nil
}

// Monitor reads every configured signal once per sync.
type Monitor struct {
	Log           *slog.Logger
	Window        time.Duration
	Severities    map[string]string
	trafficSource string
	traffic       reader
	findings      reader
	drops         reader
}

// Config selects the signals and where to read them.
type Config struct {
	// TrafficSource is hubble, traefik, ingress-nginx or empty (off).
	TrafficSource string
	// IngressNamespaces narrows Hubble traffic to flows from these namespaces.
	IngressNamespaces []string
	Findings          bool // Tetragon TracingPolicy events
	PolicyDrops       bool // Hubble policy drops
	Window            time.Duration
	Severities        map[string]string

	// Prometheus, when set, answers every query. Otherwise exporters are scraped.
	Prometheus *PromAPI

	HubbleTargets   []string
	TetragonTargets []string
	IngressTargets  []string
	// MaxGap is passed to scrape trackers; about three sync intervals.
	MaxGap time.Duration
}

// NewMonitor checks the configuration. It returns nil when nothing is enabled.
func NewMonitor(cfg Config, log *slog.Logger) (*Monitor, error) {
	if cfg.TrafficSource == "" && !cfg.Findings && !cfg.PolicyDrops {
		return nil, nil
	}
	if cfg.Window <= 0 {
		cfg.Window = 24 * time.Hour
	}
	m := &Monitor{Log: log, Window: cfg.Window, Severities: cfg.Severities, trafficSource: cfg.TrafficSource}
	build := func(sig Signal, window time.Duration, last bool, targets []string, what string) (reader, error) {
		if cfg.Prometheus != nil {
			return &promReader{api: cfg.Prometheus, signal: sig, window: window, last: last}, nil
		}
		if len(targets) == 0 {
			return nil, fmt.Errorf("%s needs LAUNCHPAD_PROMETHEUS_URL or a metrics URL to scrape", what)
		}
		return &scrapeReader{scraper: &Scraper{Targets: targets}, signal: sig, tracker: &Tracker{Window: window, MaxGap: cfg.MaxGap}}, nil
	}
	var err error
	if cfg.TrafficSource != "" {
		sig, err := TrafficSignal(cfg.TrafficSource, cfg.IngressNamespaces)
		if err != nil {
			return nil, err
		}
		targets := cfg.IngressTargets
		if cfg.TrafficSource == SourceHubble {
			targets = cfg.HubbleTargets
		}
		if m.traffic, err = build(sig, TrafficWindow, true, targets, "traffic from "+cfg.TrafficSource); err != nil {
			return nil, err
		}
	}
	if cfg.Findings {
		if m.findings, err = build(TetragonFindings(), cfg.Window, true, cfg.TetragonTargets, "Tetragon findings"); err != nil {
			return nil, err
		}
	}
	if cfg.PolicyDrops {
		if m.drops, err = build(HubblePolicyDrops(), cfg.Window, false, cfg.HubbleTargets, "Hubble policy drops"); err != nil {
			return nil, err
		}
	}
	return m, nil
}

// Severity rates a TracingPolicy.
func (m *Monitor) Severity(policy string) string {
	if s, ok := m.Severities[policy]; ok {
		return s
	}
	if s, ok := DefaultSeverities[policy]; ok {
		return s
	}
	return "medium"
}

// Observe reads every signal for the given namespaces. A signal that cannot be
// read is logged and left out, so the report says "unknown", never "zero".
func (m *Monitor) Observe(ctx context.Context, now time.Time, namespaces []string) map[string]EnvSignals {
	known := make(map[string]bool, len(namespaces))
	for _, ns := range namespaces {
		known[ns] = true
	}
	out := make(map[string]EnvSignals, len(namespaces))
	read := func(r reader, what string) (Observation, bool) {
		if r == nil {
			return Observation{}, false
		}
		obs, err := r.read(ctx, now, known)
		if err != nil {
			if m.Log != nil {
				m.Log.Warn("reading runtime signal", "signal", what, "error", err)
			}
			return Observation{}, false
		}
		return obs, true
	}
	traffic, trafficOK := read(m.traffic, "traffic")
	findings, findingsOK := read(m.findings, "findings")
	drops, dropsOK := read(m.drops, "policy drops")

	for _, ns := range namespaces {
		var env EnvSignals
		if trafficOK {
			env.Traffic = m.trafficFor(traffic, ns)
		}
		if findingsOK || dropsOK {
			env.Runtime = &Runtime{WindowHours: hours(m.Window)}
			if findingsOK {
				env.Runtime.Findings = m.findingsFor(findings, ns)
			}
			if dropsOK {
				c := drops.ByNamespace[ns]
				d := &PolicyDrops{Source: SourceHubble, CoverageHours: hours(drops.Coverage)}
				if c != nil {
					d.Ingress = round(c.Totals[KeyDropIngress])
					d.Egress = round(c.Totals[KeyDropEgress])
				}
				env.Runtime.PolicyDrops = d
			}
		}
		out[ns] = env
	}
	return out
}

func (m *Monitor) trafficFor(obs Observation, ns string) *Traffic {
	t := &Traffic{Source: m.trafficSource}
	c := obs.ByNamespace[ns]
	if c != nil {
		if at, ok := c.LastIncrease[KeyRequests]; ok {
			at = at.UTC()
			t.LastRequestAt = &at
		}
	}
	if obs.Coverage >= TrafficWindow {
		n := int64(0)
		if c != nil {
			n = round(c.Totals[KeyRequests])
		}
		t.Requests24h = &n
	}
	return t
}

func (m *Monitor) findingsFor(obs Observation, ns string) *Findings {
	f := &Findings{Source: "tetragon", CoverageHours: hours(obs.Coverage), Rules: []Rule{}}
	c := obs.ByNamespace[ns]
	if c == nil {
		return f
	}
	for key, total := range c.Totals {
		policy, ok := strings.CutPrefix(key, KeyFindingPrefix)
		n := round(total)
		if !ok || n <= 0 {
			continue
		}
		rule := Rule{Policy: policy, Severity: m.Severity(policy), Count: n}
		if at, ok := c.LastIncrease[key]; ok {
			at = at.UTC()
			rule.LastSeenAt = &at
		}
		switch rule.Severity {
		case "critical":
			f.Critical += n
		case "high":
			f.High += n
		case "low":
			f.Low += n
		default:
			rule.Severity = "medium"
			f.Medium += n
		}
		f.Rules = append(f.Rules, rule)
	}
	rank := map[string]int{"critical": 0, "high": 1, "medium": 2, "low": 3}
	sort.Slice(f.Rules, func(i, j int) bool {
		a, b := f.Rules[i], f.Rules[j]
		if rank[a.Severity] != rank[b.Severity] {
			return rank[a.Severity] < rank[b.Severity]
		}
		if a.Count != b.Count {
			return a.Count > b.Count
		}
		return a.Policy < b.Policy
	})
	if len(f.Rules) > 20 {
		f.Rules = f.Rules[:20]
	}
	return f
}

func round(v float64) int64 {
	if math.IsNaN(v) || v <= 0 {
		return 0
	}
	if math.IsInf(v, 1) {
		return math.MaxInt64
	}
	return int64(math.Round(v))
}

func hours(d time.Duration) float64 {
	return math.Round(d.Hours()*100) / 100
}

// ParseSeverities reads "policy=severity,policy=severity".
func ParseSeverities(s string) (map[string]string, error) {
	out := map[string]string{}
	for _, part := range strings.Split(s, ",") {
		part = strings.TrimSpace(part)
		if part == "" {
			continue
		}
		policy, sev, ok := strings.Cut(part, "=")
		sev = strings.ToLower(strings.TrimSpace(sev))
		valid := false
		for _, known := range Severities {
			valid = valid || known == sev
		}
		if !ok || !valid || !strings.HasPrefix(strings.TrimSpace(policy), PolicyPrefix) {
			return nil, fmt.Errorf("severity override %q must be %s<name>=critical|high|medium|low", part, PolicyPrefix)
		}
		out[strings.TrimSpace(policy)] = sev
	}
	return out, nil
}
