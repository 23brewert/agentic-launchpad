// Package flows builds a per-environment connection map from Hubble flows:
// who each workload talks to, on which port and protocol, how often, and
// whether network policy dropped it. It reads Hubble Relay's Observer API
// and keeps only counts and endpoint identities, never payloads or headers.
package flows

import (
	"errors"
	"time"

	"google.golang.org/protobuf/encoding/protowire"
)

// Field numbers from cilium/api/v1/flow/flow.proto and observer/observer.proto
// (Cilium 1.20). Decoding by hand keeps the agent free of the Cilium module.
const (
	respFlow = 1 // GetFlowsResponse.flow

	flowTime        = 1
	flowVerdict     = 2
	flowIP          = 5
	flowL4          = 6
	flowSource      = 8
	flowDestination = 9
	flowSrcNames    = 13
	flowDstNames    = 14
	flowL7          = 15
	flowDirection   = 22
	flowIsReply     = 26

	ipSource      = 1
	ipDestination = 2

	l4TCP    = 1
	l4UDP    = 2
	l4ICMPv4 = 3
	l4ICMPv6 = 4
	l4SCTP   = 5

	portSource      = 1
	portDestination = 2

	epNamespace = 3
	epLabels    = 4
	epPodName   = 5
	epWorkloads = 6

	workloadName = 1
	workloadKind = 2

	l7Type = 1
	l7DNS  = 100
	l7HTTP = 101

	httpCode     = 1
	httpMethod   = 2
	httpProtocol = 4

	dnsQuery = 1

	// GetFlowsRequest
	reqFollow = 3
)

// Verdict values.
const (
	VerdictForwarded = 1
	VerdictDropped   = 2
)

// TrafficDirection values.
const (
	DirectionIngress = 1
	DirectionEgress  = 2
)

// L7FlowType values.
const (
	L7Request  = 1
	L7Response = 2
)

// Workload is the controller that owns a pod.
type Workload struct {
	Name string
	Kind string
}

// Endpoint is one side of a flow as Cilium identifies it.
type Endpoint struct {
	Namespace string
	PodName   string
	Labels    []string
	Workloads []Workload
}

// Flow holds the fields of a Hubble flow the connection map uses.
type Flow struct {
	Time       time.Time
	Verdict    int
	SrcIP      string
	DstIP      string
	Protocol   string // TCP, UDP, SCTP or ICMP; empty for other traffic
	SrcPort    uint32
	DstPort    uint32
	Src        Endpoint
	Dst        Endpoint
	SrcNames   []string
	DstNames   []string
	Direction  int
	IsReply    *bool
	L7Type     int
	L7         string // http or dns when Cilium's proxy saw the request
	HTTPCode   uint32
	HTTPMethod string
	HTTPProto  string
	DNSQuery   string
}

var errTruncated = errors.New("truncated protobuf")

// each calls fn for every field in b. fn gets the raw value for bytes fields
// and the number for varint fields.
func each(b []byte, fn func(num protowire.Number, typ protowire.Type, v uint64, raw []byte)) error {
	for len(b) > 0 {
		num, typ, n := protowire.ConsumeTag(b)
		if n < 0 {
			return errTruncated
		}
		b = b[n:]
		switch typ {
		case protowire.VarintType:
			v, m := protowire.ConsumeVarint(b)
			if m < 0 {
				return errTruncated
			}
			fn(num, typ, v, nil)
			b = b[m:]
		case protowire.BytesType:
			v, m := protowire.ConsumeBytes(b)
			if m < 0 {
				return errTruncated
			}
			fn(num, typ, 0, v)
			b = b[m:]
		default:
			m := protowire.ConsumeFieldValue(num, typ, b)
			if m < 0 {
				return errTruncated
			}
			b = b[m:]
		}
	}
	return nil
}

// DecodeResponse returns the flow in a GetFlowsResponse, or nil for node
// status and lost-event messages.
func DecodeResponse(b []byte) (*Flow, error) {
	var raw []byte
	if err := each(b, func(num protowire.Number, typ protowire.Type, _ uint64, v []byte) {
		if num == respFlow && typ == protowire.BytesType {
			raw = v
		}
	}); err != nil || raw == nil {
		return nil, err
	}
	return DecodeFlow(raw)
}

// DecodeFlow decodes a flow.Flow message.
func DecodeFlow(b []byte) (*Flow, error) {
	f := &Flow{}
	var inner error
	keep := func(err error) {
		if err != nil && inner == nil {
			inner = err
		}
	}
	err := each(b, func(num protowire.Number, typ protowire.Type, v uint64, raw []byte) {
		switch num {
		case flowTime:
			keep(decodeTime(raw, &f.Time))
		case flowVerdict:
			f.Verdict = int(v)
		case flowIP:
			keep(each(raw, func(n protowire.Number, _ protowire.Type, _ uint64, s []byte) {
				switch n {
				case ipSource:
					f.SrcIP = string(s)
				case ipDestination:
					f.DstIP = string(s)
				}
			}))
		case flowL4:
			keep(decodeL4(raw, f))
		case flowSource:
			keep(decodeEndpoint(raw, &f.Src))
		case flowDestination:
			keep(decodeEndpoint(raw, &f.Dst))
		case flowSrcNames:
			f.SrcNames = append(f.SrcNames, string(raw))
		case flowDstNames:
			f.DstNames = append(f.DstNames, string(raw))
		case flowL7:
			keep(decodeL7(raw, f))
		case flowDirection:
			f.Direction = int(v)
		case flowIsReply:
			reply := false
			keep(each(raw, func(n protowire.Number, _ protowire.Type, x uint64, _ []byte) {
				if n == 1 {
					reply = x != 0
				}
			}))
			f.IsReply = &reply
		}
	})
	if err != nil {
		return nil, err
	}
	return f, inner
}

func decodeTime(b []byte, t *time.Time) error {
	var sec, nsec int64
	err := each(b, func(n protowire.Number, _ protowire.Type, v uint64, _ []byte) {
		switch n {
		case 1:
			sec = int64(v)
		case 2:
			nsec = int64(v)
		}
	})
	*t = time.Unix(sec, nsec).UTC()
	return err
}

func decodeL4(b []byte, f *Flow) error {
	return each(b, func(num protowire.Number, _ protowire.Type, _ uint64, raw []byte) {
		switch num {
		case l4TCP, l4UDP, l4SCTP:
			f.Protocol = map[protowire.Number]string{l4TCP: "TCP", l4UDP: "UDP", l4SCTP: "SCTP"}[num]
			_ = each(raw, func(n protowire.Number, _ protowire.Type, v uint64, _ []byte) {
				switch n {
				case portSource:
					f.SrcPort = uint32(v)
				case portDestination:
					f.DstPort = uint32(v)
				}
			})
		case l4ICMPv4, l4ICMPv6:
			f.Protocol = "ICMP"
		}
	})
}

func decodeEndpoint(b []byte, e *Endpoint) error {
	return each(b, func(num protowire.Number, _ protowire.Type, _ uint64, raw []byte) {
		switch num {
		case epNamespace:
			e.Namespace = string(raw)
		case epLabels:
			e.Labels = append(e.Labels, string(raw))
		case epPodName:
			e.PodName = string(raw)
		case epWorkloads:
			var w Workload
			_ = each(raw, func(n protowire.Number, _ protowire.Type, _ uint64, s []byte) {
				switch n {
				case workloadName:
					w.Name = string(s)
				case workloadKind:
					w.Kind = string(s)
				}
			})
			e.Workloads = append(e.Workloads, w)
		}
	})
}

func decodeL7(b []byte, f *Flow) error {
	return each(b, func(num protowire.Number, _ protowire.Type, v uint64, raw []byte) {
		switch num {
		case l7Type:
			f.L7Type = int(v)
		case l7HTTP:
			f.L7 = "http"
			_ = each(raw, func(n protowire.Number, _ protowire.Type, x uint64, s []byte) {
				switch n {
				case httpCode:
					f.HTTPCode = uint32(x)
				case httpMethod:
					f.HTTPMethod = string(s)
				case httpProtocol:
					f.HTTPProto = string(s)
				}
			})
		case l7DNS:
			f.L7 = "dns"
			_ = each(raw, func(n protowire.Number, _ protowire.Type, _ uint64, s []byte) {
				if n == dnsQuery {
					f.DNSQuery = string(s)
				}
			})
		}
	})
}

// FollowRequest is a GetFlowsRequest that streams new flows as they happen.
func FollowRequest() []byte {
	b := protowire.AppendTag(nil, reqFollow, protowire.VarintType)
	return protowire.AppendVarint(b, 1)
}
