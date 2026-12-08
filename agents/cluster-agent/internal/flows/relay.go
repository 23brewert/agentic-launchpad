package flows

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/mem"
)

// DefaultRelayAddr is Hubble Relay's Service as the Cilium chart creates it.
const DefaultRelayAddr = "hubble-relay.kube-system.svc:80"

const getFlowsMethod = "/observer.Observer/GetFlows"

// codecV2 passes protobuf bytes through, so messages are encoded and decoded by hand.
type codecV2 struct{}

func (codecV2) Name() string { return "proto" }

func (codecV2) Marshal(v any) (mem.BufferSlice, error) {
	b, ok := v.(*[]byte)
	if !ok {
		return nil, fmt.Errorf("flows codec: unexpected %T", v)
	}
	return mem.BufferSlice{mem.SliceBuffer(*b)}, nil
}

func (codecV2) Unmarshal(data mem.BufferSlice, v any) error {
	b, ok := v.(*[]byte)
	if !ok {
		return fmt.Errorf("flows codec: unexpected %T", v)
	}
	*b = data.Materialize()
	return nil
}

// RelayConfig says where Hubble Relay is and how to reach it.
type RelayConfig struct {
	Addr string
	// CAFile turns on TLS, trusting this CA. Empty means plaintext, the Cilium chart's default inside the cluster.
	CAFile     string
	ServerName string
}

// Stream follows Hubble Relay's flows into agg until ctx ends, reconnecting
// with backoff. It never returns an error: the report says when it is not live.
func Stream(ctx context.Context, cfg RelayConfig, agg *Aggregator, log *slog.Logger) {
	backoff := time.Second
	for ctx.Err() == nil {
		started := time.Now()
		err := follow(ctx, cfg, agg)
		agg.SetLive(false, time.Now())
		if ctx.Err() != nil {
			return
		}
		if time.Since(started) > time.Minute {
			backoff = time.Second
		}
		log.Warn("hubble relay stream ended; retrying", "addr", cfg.Addr, "error", err, "retryIn", backoff.String())
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, time.Minute)
	}
}

func dialOptions(cfg RelayConfig) ([]grpc.DialOption, error) {
	if cfg.CAFile == "" {
		return []grpc.DialOption{grpc.WithTransportCredentials(insecure.NewCredentials())}, nil
	}
	pem, err := os.ReadFile(cfg.CAFile)
	if err != nil {
		return nil, err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(pem) {
		return nil, errors.New("no certificates in " + cfg.CAFile)
	}
	return []grpc.DialOption{grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{
		RootCAs:    pool,
		ServerName: cfg.ServerName,
		MinVersion: tls.VersionTLS12,
	}))}, nil
}

func follow(ctx context.Context, cfg RelayConfig, agg *Aggregator) error {
	opts, err := dialOptions(cfg)
	if err != nil {
		return err
	}
	conn, err := grpc.NewClient(cfg.Addr, append(opts, grpc.WithDefaultCallOptions(grpc.ForceCodecV2(codecV2{})))...)
	if err != nil {
		return err
	}
	defer conn.Close()
	stream, err := conn.NewStream(ctx, &grpc.StreamDesc{StreamName: "GetFlows", ServerStreams: true}, getFlowsMethod)
	if err != nil {
		return err
	}
	req := FollowRequest()
	if err := stream.SendMsg(&req); err != nil {
		return err
	}
	if err := stream.CloseSend(); err != nil {
		return err
	}
	for {
		var msg []byte
		if err := stream.RecvMsg(&msg); err != nil {
			if errors.Is(err, io.EOF) {
				return errors.New("stream closed by relay")
			}
			return err
		}
		agg.SetLive(true, time.Now())
		f, err := DecodeResponse(msg)
		if err != nil {
			continue
		}
		agg.Add(f)
	}
}
