package flows

import (
	"sort"
	"strings"
	"sync"
	"time"
)

// Window is how far back the connection map looks.
const Window = 24 * time.Hour

// Peer kinds in the report.
const (
	KindWorkload = "workload" // a pod's controller, in any namespace
	KindExternal = "external" // outside the cluster
	KindCluster  = "cluster"  // the node, the API server and other Cilium reserved identities
)

// Peer is one end of a connection.
type Peer struct {
	Kind      string   `json:"kind"`
	Namespace string   `json:"namespace,omitempty"`
	Name      string   `json:"name"`
	IP        string   `json:"ip,omitempty"`
	Names     []string `json:"names,omitempty"`
}

// HTTPStats counts requests Cilium's proxy saw on a connection.
type HTTPStats struct {
	Requests  int64    `json:"requests"`
	Errors4xx int64    `json:"errors4xx"`
	Errors5xx int64    `json:"errors5xx"`
	Methods   []string `json:"methods,omitempty"`
	Protocol  string   `json:"protocol,omitempty"`
}

// Connection is the traffic from one peer to another on one port in the window.
type Connection struct {
	From        Peer       `json:"from"`
	To          Peer       `json:"to"`
	Protocol    string     `json:"protocol"`
	Port        uint32     `json:"port"`
	L7          string     `json:"l7,omitempty"`
	Flows       int64      `json:"flows"`
	Dropped     int64      `json:"dropped"`
	HTTP        *HTTPStats `json:"http,omitempty"`
	DNSQueries  []string   `json:"dnsQueries,omitempty"`
	FirstSeenAt time.Time  `json:"firstSeenAt"`
	LastSeenAt  time.Time  `json:"lastSeenAt"`
	// LastDroppedAt and LastAllowedAt tell a policy that has since been
	// fixed (allowed after the last drop) from one still denying traffic.
	LastDroppedAt *time.Time `json:"lastDroppedAt,omitempty"`
	LastAllowedAt *time.Time `json:"lastAllowedAt,omitempty"`
}

// Connections is the connections block of an environment in the status report.
type Connections struct {
	Source        string  `json:"source"`
	CoverageHours float64 `json:"coverageHours"`
	// Live is false when the agent has lost its stream to Hubble Relay.
	Live      bool         `json:"live"`
	Truncated bool         `json:"truncated"`
	Items     []Connection `json:"items"`
}

const (
	maxNames      = 5
	maxQueries    = 10
	maxMethods    = 8
	maxPerEnv     = 300
	defaultMaxKey = 20000
)

type bucket struct {
	hour                int64
	flows, dropped      int64
	req, err4xx, err5xx int64
}

type edge struct {
	from, to    Peer
	protocol    string
	port        uint32
	l7          string
	buckets     []bucket
	methods     []string
	httpProto   string
	queries     []string
	first, last time.Time
	lastDropped time.Time
	lastAllowed time.Time
}

// Aggregator keeps hourly counts per connection. It is safe for concurrent use.
type Aggregator struct {
	mu      sync.Mutex
	edges   map[string]*edge
	maxKeys int
	since   time.Time
	live    bool
}

// NewAggregator returns an empty aggregator.
func NewAggregator() *Aggregator {
	return &Aggregator{edges: map[string]*edge{}, maxKeys: defaultMaxKey}
}

// SetLive records whether the flow stream is connected; the first connection starts coverage.
func (a *Aggregator) SetLive(live bool, now time.Time) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.live = live
	if live && a.since.IsZero() {
		a.since = now
	}
}

func hasLabel(e Endpoint, label string) bool {
	for _, l := range e.Labels {
		if l == label {
			return true
		}
	}
	return false
}

func labelValue(e Endpoint, key string) string {
	for _, l := range e.Labels {
		if v, ok := strings.CutPrefix(l, key+"="); ok {
			return v
		}
	}
	return ""
}

var reserved = []string{"world", "host", "remote-node", "kube-apiserver", "ingress", "health", "init", "unmanaged"}

// peer names one side of a flow the way people know it: the Launchpad
// service, the controller, or the outside address and its DNS names.
func peer(e Endpoint, ip string, names []string) Peer {
	for _, r := range reserved {
		if !hasLabel(e, "reserved:"+r) {
			continue
		}
		if r == "world" {
			p := Peer{Kind: KindExternal, Name: ip, IP: ip}
			if len(names) > 0 {
				p.Name = names[0]
				p.Names = limit(names, maxNames)
			}
			return p
		}
		if r == "remote-node" || r == "host" {
			r = "node"
		}
		return Peer{Kind: KindCluster, Name: r}
	}
	if e.Namespace == "" {
		if ip == "" {
			return Peer{Kind: KindCluster, Name: "unknown"}
		}
		return Peer{Kind: KindExternal, Name: ip, IP: ip, Names: limit(names, maxNames)}
	}
	name := labelValue(e, "k8s:launchpad/service")
	if name == "" {
		name = labelValue(e, "k8s:launchpad/dependency")
	}
	if name == "" && len(e.Workloads) > 0 {
		name = e.Workloads[0].Name
	}
	if name == "" {
		name = labelValue(e, "k8s:app.kubernetes.io/name")
	}
	if name == "" {
		name = e.PodName
	}
	return Peer{Kind: KindWorkload, Namespace: e.Namespace, Name: name}
}

func limit(s []string, n int) []string {
	if len(s) > n {
		return append([]string(nil), s[:n]...)
	}
	return append([]string(nil), s...)
}

func addUnique(list []string, v string, max int) []string {
	if v == "" || len(list) >= max {
		return list
	}
	for _, x := range list {
		if x == v {
			return list
		}
	}
	return append(list, v)
}

func key(from, to Peer, protocol string, port uint32) string {
	toID := to.Name
	if to.Kind == KindExternal {
		toID = to.IP
	}
	fromID := from.Name
	if from.Kind == KindExternal {
		fromID = from.IP
	}
	return strings.Join([]string{from.Kind, from.Namespace, fromID, to.Kind, to.Namespace, toID, protocol, itoa(port)}, "|")
}

func itoa(v uint32) string {
	if v == 0 {
		return "0"
	}
	var b [10]byte
	i := len(b)
	for v > 0 {
		i--
		b[i] = byte('0' + v%10)
		v /= 10
	}
	return string(b[i:])
}

// Add counts one flow. Pod-to-pod traffic is seen twice, at the sender and the
// receiver, so a forwarded flow counts only where it starts: at egress when the
// source is a pod, at ingress otherwise. Replies are not counted as connections.
func (a *Aggregator) Add(f *Flow) {
	if f == nil || f.Protocol == "" {
		return
	}
	reply := f.IsReply != nil && *f.IsReply
	src, dst := f.Src, f.Dst
	srcIP, dstIP := f.SrcIP, f.DstIP
	srcNames, dstNames := f.SrcNames, f.DstNames
	port := f.DstPort
	isResponse := f.L7 != "" && f.L7Type == L7Response
	if isResponse {
		// A response travels back: key it on the request's direction.
		src, dst = dst, src
		srcIP, dstIP = dstIP, srcIP
		srcNames, dstNames = dstNames, srcNames
		port = f.SrcPort
	} else if reply && f.Verdict != VerdictDropped {
		return
	}
	if f.L7 == "" && f.Verdict != VerdictDropped {
		fromPod := src.PodName != ""
		if fromPod && f.Direction != DirectionEgress || !fromPod && f.Direction != DirectionIngress {
			return
		}
	}
	from := peer(src, srcIP, srcNames)
	to := peer(dst, dstIP, dstNames)
	k := key(from, to, f.Protocol, port)
	at := f.Time
	if at.IsZero() {
		at = time.Now().UTC()
	}
	hour := at.Unix() / 3600

	a.mu.Lock()
	defer a.mu.Unlock()
	e := a.edges[k]
	if e == nil {
		if len(a.edges) >= a.maxKeys {
			a.evict()
		}
		e = &edge{from: from, to: to, protocol: f.Protocol, port: port, first: at}
		a.edges[k] = e
	}
	if to.Kind == KindExternal {
		for _, n := range to.Names {
			e.to.Names = addUnique(e.to.Names, n, maxNames)
		}
		if e.to.Name == e.to.IP && len(e.to.Names) > 0 {
			e.to.Name = e.to.Names[0]
		}
	}
	if at.After(e.last) {
		e.last = at
	}
	if at.Before(e.first) {
		e.first = at
	}
	b := e.bucket(hour)
	if f.Verdict == VerdictDropped {
		if at.After(e.lastDropped) {
			e.lastDropped = at
		}
	} else if at.After(e.lastAllowed) {
		e.lastAllowed = at
	}
	switch {
	case f.Verdict == VerdictDropped:
		b.dropped++
	case f.L7 == "http":
		e.l7 = "http"
		if isResponse {
			switch {
			case f.HTTPCode >= 500:
				b.err5xx++
			case f.HTTPCode >= 400:
				b.err4xx++
			}
		} else {
			b.req++
			e.methods = addUnique(e.methods, f.HTTPMethod, maxMethods)
			if f.HTTPProto != "" {
				e.httpProto = f.HTTPProto
			}
		}
	case f.L7 == "dns":
		e.l7 = "dns"
		if !isResponse {
			b.req++
			e.queries = addUnique(e.queries, strings.TrimSuffix(f.DNSQuery, "."), maxQueries)
		}
	default:
		b.flows++
	}
}

func (e *edge) bucket(hour int64) *bucket {
	for i := range e.buckets {
		if e.buckets[i].hour == hour {
			return &e.buckets[i]
		}
	}
	e.buckets = append(e.buckets, bucket{hour: hour})
	return &e.buckets[len(e.buckets)-1]
}

// evict drops the tenth of edges seen longest ago. Called with the lock held.
func (a *Aggregator) evict() {
	type aged struct {
		k    string
		last time.Time
	}
	all := make([]aged, 0, len(a.edges))
	for k, e := range a.edges {
		all = append(all, aged{k, e.last})
	}
	sort.Slice(all, func(i, j int) bool { return all[i].last.Before(all[j].last) })
	for _, x := range all[:len(all)/10+1] {
		delete(a.edges, x.k)
	}
}

// Snapshot returns the connections of each namespace in the window: those
// whose source or destination is in it, busiest and dropped first.
func (a *Aggregator) Snapshot(now time.Time, namespaces []string) map[string]*Connections {
	a.mu.Lock()
	defer a.mu.Unlock()
	cutoff := now.Add(-Window).Unix() / 3600
	want := map[string]bool{}
	for _, ns := range namespaces {
		want[ns] = true
	}
	coverage := 0.0
	if !a.since.IsZero() {
		coverage = min(now.Sub(a.since).Hours(), Window.Hours())
	}
	out := map[string]*Connections{}
	for _, ns := range namespaces {
		out[ns] = &Connections{Source: "hubble-relay", CoverageHours: round1(coverage), Live: a.live, Items: []Connection{}}
	}
	for k, e := range a.edges {
		kept := e.buckets[:0]
		var c Connection
		var req, e4, e5 int64
		for _, b := range e.buckets {
			if b.hour <= cutoff {
				continue
			}
			kept = append(kept, b)
			c.Flows += b.flows
			c.Dropped += b.dropped
			req += b.req
			e4 += b.err4xx
			e5 += b.err5xx
		}
		e.buckets = kept
		if len(kept) == 0 {
			delete(a.edges, k)
			continue
		}
		c.From, c.To, c.Protocol, c.Port, c.L7 = e.from, e.to, e.protocol, e.port, e.l7
		c.FirstSeenAt, c.LastSeenAt = e.first, e.last
		if c.Dropped > 0 && !e.lastDropped.IsZero() {
			d := e.lastDropped
			c.LastDroppedAt = &d
		}
		if !e.lastAllowed.IsZero() && e.lastAllowed.Unix()/3600 > cutoff {
			al := e.lastAllowed
			c.LastAllowedAt = &al
		}
		if e.l7 == "http" {
			c.HTTP = &HTTPStats{Requests: req, Errors4xx: e4, Errors5xx: e5, Methods: limit(e.methods, maxMethods), Protocol: e.httpProto}
			c.Flows += req
		}
		if e.l7 == "dns" {
			c.DNSQueries = limit(e.queries, maxQueries)
			c.Flows += req
		}
		for _, ns := range []string{e.from.Namespace, e.to.Namespace} {
			if want[ns] {
				out[ns].Items = append(out[ns].Items, c)
				if e.from.Namespace == e.to.Namespace {
					break
				}
			}
		}
	}
	for _, conns := range out {
		sort.Slice(conns.Items, func(i, j int) bool {
			x, y := conns.Items[i], conns.Items[j]
			if (x.Dropped > 0) != (y.Dropped > 0) {
				return x.Dropped > 0
			}
			if x.Flows+x.Dropped != y.Flows+y.Dropped {
				return x.Flows+x.Dropped > y.Flows+y.Dropped
			}
			return key(x.From, x.To, x.Protocol, x.Port) < key(y.From, y.To, y.Protocol, y.Port)
		})
		if len(conns.Items) > maxPerEnv {
			conns.Items = conns.Items[:maxPerEnv]
			conns.Truncated = true
		}
	}
	return out
}

func round1(v float64) float64 {
	return float64(int64(v*10+0.5)) / 10
}
