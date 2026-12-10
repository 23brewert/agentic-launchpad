package flows

import (
	"context"
	"io"
	"log/slog"
	"net"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/protobuf/encoding/protowire"
)

// Encoders for test flows, using the same field numbers as the decoder reads.
func msg(fields ...[]byte) []byte {
	var b []byte
	for _, f := range fields {
		b = append(b, f...)
	}
	return b
}

func str(n protowire.Number, s string) []byte {
	return protowire.AppendString(protowire.AppendTag(nil, n, protowire.BytesType), s)
}

func sub(n protowire.Number, m []byte) []byte {
	return protowire.AppendBytes(protowire.AppendTag(nil, n, protowire.BytesType), m)
}

func num(n protowire.Number, v uint64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(nil, n, protowire.VarintType), v)
}

type ep struct {
	ns, pod, workload string
	labels            []string
}

func endpoint(e ep) []byte {
	b := msg(str(epNamespace, e.ns), str(epPodName, e.pod))
	for _, l := range e.labels {
		b = append(b, str(epLabels, l)...)
	}
	if e.workload != "" {
		b = append(b, sub(epWorkloads, msg(str(workloadName, e.workload), str(workloadKind, "Deployment")))...)
	}
	return b
}

type testFlow struct {
	at               time.Time
	verdict          uint64
	src, dst         ep
	srcIP, dstIP     string
	proto            protowire.Number
	srcPort, dstPort uint64
	dir              uint64
	reply            bool
	dstNames         []string
	http             *struct {
		typ    uint64
		code   uint64
		method string
	}
}

func encode(t testFlow) []byte {
	b := msg(
		sub(flowTime, msg(num(1, uint64(t.at.Unix())))),
		num(flowVerdict, t.verdict),
		sub(flowIP, msg(str(ipSource, t.srcIP), str(ipDestination, t.dstIP))),
		sub(flowL4, sub(t.proto, msg(num(portSource, t.srcPort), num(portDestination, t.dstPort)))),
		sub(flowSource, endpoint(t.src)),
		sub(flowDestination, endpoint(t.dst)),
		num(flowDirection, t.dir),
	)
	for _, n := range t.dstNames {
		b = append(b, str(flowDstNames, n)...)
	}
	if t.reply {
		b = append(b, sub(flowIsReply, num(1, 1))...)
	}
	if t.http != nil {
		b = append(b, sub(flowL7, msg(num(l7Type, t.http.typ), sub(l7HTTP, msg(num(httpCode, t.http.code), str(httpMethod, t.http.method), str(httpProtocol, "HTTP/1.1")))))...)
	}
	return sub(respFlow, b)
}

var (
	now  = time.Date(2026, 12, 8, 12, 0, 0, 0, time.UTC)
	web  = ep{ns: "shop-dev", pod: "web-abc", workload: "web", labels: []string{"k8s:launchpad/service=web"}}
	api  = ep{ns: "shop-dev", pod: "api-def", workload: "api", labels: []string{"k8s:launchpad/service=api"}}
	db   = ep{ns: "shop-dev", pod: "db-1", labels: []string{"k8s:cnpg.io/cluster=db"}, workload: "db"}
	ing  = ep{ns: "kube-system", pod: "traefik-x", workload: "traefik"}
	wrld = ep{labels: []string{"reserved:world"}}
)

func decode(t *testing.T, tf testFlow) *Flow {
	t.Helper()
	f, err := DecodeResponse(encode(tf))
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func TestDecodeFlow(t *testing.T) {
	f := decode(t, testFlow{at: now, verdict: VerdictForwarded, src: web, dst: api, srcIP: "10.0.0.1", dstIP: "10.0.0.2", proto: l4TCP, srcPort: 40000, dstPort: 8080, dir: DirectionEgress, dstNames: []string{"api.example.internal"}})
	if f.Protocol != "TCP" || f.DstPort != 8080 || f.SrcPort != 40000 || f.SrcIP != "10.0.0.1" || f.DstIP != "10.0.0.2" {
		t.Fatalf("l3/l4: %+v", f)
	}
	if f.Src.Namespace != "shop-dev" || f.Src.PodName != "web-abc" || f.Src.Workloads[0].Name != "web" || f.Src.Labels[0] != "k8s:launchpad/service=web" {
		t.Fatalf("endpoint: %+v", f.Src)
	}
	if !f.Time.Equal(now) || f.Direction != DirectionEgress || f.Verdict != VerdictForwarded || f.DstNames[0] != "api.example.internal" {
		t.Fatalf("flow: %+v", f)
	}
}

func TestAggregateDedupesAndNamesPeers(t *testing.T) {
	agg := NewAggregator()
	agg.SetLive(true, now.Add(-2*time.Hour))
	base := testFlow{at: now, verdict: VerdictForwarded, srcIP: "10.0.0.1", dstIP: "10.0.0.2", proto: l4TCP, srcPort: 40000}
	// web -> api seen at both ends, plus a reply that must not count.
	f1 := base
	f1.src, f1.dst, f1.dstPort, f1.dir = web, api, 8080, DirectionEgress
	f2 := f1
	f2.dir = DirectionIngress
	f3 := f1
	f3.src, f3.dst, f3.reply, f3.srcPort, f3.dstPort = api, web, true, 8080, 40000
	// api -> db, and api -> an outside API, plus a dropped SSH attempt.
	f4 := base
	f4.src, f4.dst, f4.dstPort, f4.dir = api, db, 5432, DirectionEgress
	f5 := base
	f5.src, f5.dst, f5.dstIP, f5.dstPort, f5.dir, f5.dstNames = api, wrld, "203.0.113.10", 443, DirectionEgress, []string{"api.stripe.example"}
	f6 := base
	f6.src, f6.dst, f6.dstIP, f6.dstPort, f6.dir, f6.verdict = api, wrld, "198.51.100.7", 22, DirectionEgress, VerdictDropped
	// Ingress controller -> web, observed at web's node.
	f7 := base
	f7.src, f7.dst, f7.dstPort, f7.dir = ing, web, 8080, DirectionEgress
	// Other projects' traffic stays out.
	f8 := base
	f8.src, f8.dst, f8.dstPort, f8.dir = ep{ns: "other-dev", pod: "x", workload: "x"}, ep{ns: "other-dev", pod: "y", workload: "y"}, 80, DirectionEgress
	for _, tf := range []testFlow{f1, f1, f2, f3, f4, f5, f6, f7, f8} {
		agg.Add(decode(t, tf))
	}

	snap := agg.Snapshot(now.Add(time.Minute), []string{"shop-dev"})["shop-dev"]
	if !snap.Live || snap.CoverageHours != 2 || snap.Source != "hubble-relay" {
		t.Fatalf("header: %+v", snap)
	}
	got := map[string]Connection{}
	for _, c := range snap.Items {
		got[c.From.Name+"->"+c.To.Name+":"+itoa(c.Port)] = c
	}
	if len(got) != 5 {
		t.Fatalf("want 5 connections, got %v", got)
	}
	if c := got["web->api:8080"]; c.Flows != 2 || c.To.Kind != KindWorkload || c.Protocol != "TCP" {
		t.Fatalf("web->api: %+v", c)
	}
	if c := got["api->db:5432"]; c.Flows != 1 {
		t.Fatalf("api->db: %+v", c)
	}
	if c := got["api->api.stripe.example:443"]; c.To.Kind != KindExternal || c.To.IP != "203.0.113.10" || c.To.Names[0] != "api.stripe.example" {
		t.Fatalf("external: %+v", c)
	}
	if c := got["api->198.51.100.7:22"]; c.Dropped != 1 || c.Flows != 0 {
		t.Fatalf("dropped: %+v", c)
	}
	if snap.Items[0].Dropped != 1 {
		t.Fatalf("dropped connections sort first: %+v", snap.Items[0])
	}
	if c := got["traefik->web:8080"]; c.From.Namespace != "kube-system" {
		t.Fatalf("ingress: %+v", c)
	}
}

func TestAggregateHTTPAndWindow(t *testing.T) {
	agg := NewAggregator()
	req := testFlow{at: now, verdict: VerdictForwarded, src: web, dst: api, proto: l4TCP, srcPort: 40000, dstPort: 8080, dir: DirectionEgress}
	req.http = &struct {
		typ    uint64
		code   uint64
		method string
	}{L7Request, 0, "GET"}
	resp := req
	resp.src, resp.dst, resp.srcPort, resp.dstPort, resp.reply = api, web, 8080, 40000, true
	resp.http = &struct {
		typ    uint64
		code   uint64
		method string
	}{L7Response, 503, ""}
	old := testFlow{at: now.Add(-30 * time.Hour), verdict: VerdictForwarded, src: web, dst: db, proto: l4TCP, dstPort: 5432, dir: DirectionEgress}
	for _, tf := range []testFlow{req, req, resp, old} {
		agg.Add(decode(t, tf))
	}
	snap := agg.Snapshot(now, []string{"shop-dev"})["shop-dev"]
	if len(snap.Items) != 1 {
		t.Fatalf("old connections age out: %+v", snap.Items)
	}
	c := snap.Items[0]
	if c.L7 != "http" || c.HTTP.Requests != 2 || c.HTTP.Errors5xx != 1 || c.HTTP.Methods[0] != "GET" || c.Port != 8080 || c.From.Name != "web" {
		t.Fatalf("http: %+v %+v", c, c.HTTP)
	}
}

func TestStreamFromRelay(t *testing.T) {
	lis, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	flow := encode(testFlow{at: time.Now(), verdict: VerdictForwarded, src: web, dst: api, proto: l4TCP, dstPort: 8080, dir: DirectionEgress})
	gotReq := make(chan []byte, 1)
	srv := grpc.NewServer(grpc.ForceServerCodecV2(codecV2{}), grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
		method, _ := grpc.MethodFromServerStream(stream)
		if method != getFlowsMethod {
			t.Errorf("method %s", method)
		}
		var req []byte
		if err := stream.RecvMsg(&req); err != nil && err != io.EOF {
			return err
		}
		gotReq <- req
		if err := stream.SendMsg(&flow); err != nil {
			return err
		}
		<-stream.Context().Done()
		return nil
	}))
	go func() { _ = srv.Serve(lis) }()
	defer srv.Stop()

	agg := NewAggregator()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go Stream(ctx, RelayConfig{Addr: lis.Addr().String()}, agg, slog.New(slog.DiscardHandler))

	if req := <-gotReq; string(req) != string(FollowRequest()) {
		t.Fatalf("request %x", req)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		snap := agg.Snapshot(time.Now(), []string{"shop-dev"})["shop-dev"]
		if len(snap.Items) == 1 && snap.Live {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("flow from the relay never arrived")
}

func TestAggregateTellsFixedPolicyFromDenied(t *testing.T) {
	agg := NewAggregator()
	agg.SetLive(true, now.Add(-3*time.Hour))
	base := testFlow{verdict: VerdictForwarded, srcIP: "10.0.0.1", dstIP: "10.0.0.2", proto: l4TCP, srcPort: 40000}
	// Ingress controller to web: dropped two hours ago, allowed after a policy fix.
	dropped := base
	dropped.at, dropped.src, dropped.dst, dropped.dstPort, dropped.dir, dropped.verdict = now.Add(-2*time.Hour), ing, web, 8080, DirectionIngress, VerdictDropped
	allowed := base
	allowed.at, allowed.src, allowed.dst, allowed.dstPort, allowed.dir = now.Add(-time.Hour), ing, web, 8080, DirectionEgress
	// api to an outside host: still dropped.
	still := base
	still.at, still.src, still.dst, still.dstIP, still.dstPort, still.dir, still.verdict = now, api, wrld, "198.51.100.7", 22, DirectionEgress, VerdictDropped
	for _, tf := range []testFlow{dropped, allowed, still} {
		agg.Add(decode(t, tf))
	}
	got := map[string]Connection{}
	for _, c := range agg.Snapshot(now.Add(time.Minute), []string{"shop-dev"})["shop-dev"].Items {
		got[c.From.Name+"->"+c.To.Name+":"+itoa(c.Port)] = c
	}
	fixed := got["traefik->web:8080"]
	if fixed.Dropped != 1 || fixed.LastDroppedAt == nil || fixed.LastAllowedAt == nil || !fixed.LastAllowedAt.After(*fixed.LastDroppedAt) {
		t.Fatalf("fixed policy: %+v", fixed)
	}
	denied := got["api->198.51.100.7:22"]
	if denied.LastDroppedAt == nil || denied.LastAllowedAt != nil {
		t.Fatalf("still denied: %+v", denied)
	}
}
