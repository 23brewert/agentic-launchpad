package work

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/report"
)

func TestPollsRunsAndAnswers(t *testing.T) {
	var mu sync.Mutex
	answers := map[string]map[string]any{}
	served := false
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer lp_ca_test" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/clusters/rke2-dev/agent/requests":
			if r.URL.Query().Get("wait") != "1" {
				t.Errorf("wait = %q", r.URL.Query().Get("wait"))
			}
			items := []Item{}
			if !served {
				served = true
				items = []Item{
					{ID: "a", Kind: "logs", Request: json.RawMessage(`{"namespace":"shop-dev"}`)},
					{ID: "b", Kind: "upgrade", Request: json.RawMessage(`{}`)},
					{ID: "c", Kind: "fail", Request: json.RawMessage(`{}`)},
				}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"items": items})
		case r.Method == http.MethodPost:
			body, _ := io.ReadAll(r.Body)
			var answer map[string]any
			_ = json.Unmarshal(body, &answer)
			answers[r.URL.Path[len("/api/v1/clusters/rke2-dev/agent/requests/"):]] = answer
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer srv.Close()

	p := &Poller{
		Client: &report.Client{BaseURL: srv.URL, Cluster: "rke2-dev", Token: func() (string, error) { return "lp_ca_test", nil }},
		Handlers: map[string]Handler{
			"logs": func(_ context.Context, raw json.RawMessage) (any, error) {
				var req struct{ Namespace string }
				_ = json.Unmarshal(raw, &req)
				return map[string]string{"namespace": req.Namespace}, nil
			},
			"fail": func(context.Context, json.RawMessage) (any, error) { return nil, errors.New("forbidden") },
		},
		Log:  slog.New(slog.DiscardHandler),
		Wait: time.Second,
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { p.Run(ctx); close(done) }()
	deadline := time.Now().Add(5 * time.Second)
	for {
		mu.Lock()
		n := len(answers)
		mu.Unlock()
		if n == 3 || time.Now().After(deadline) {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	cancel()
	<-done

	if got := answers["a"]["result"].(map[string]any)["namespace"]; got != "shop-dev" {
		t.Fatalf("logs answer = %v", answers["a"])
	}
	if got, _ := answers["b"]["error"].(string); got == "" {
		t.Fatalf("unknown kind answer = %v", answers["b"])
	}
	if got := answers["c"]["error"]; got != "forbidden" {
		t.Fatalf("failed answer = %v", answers["c"])
	}
}
