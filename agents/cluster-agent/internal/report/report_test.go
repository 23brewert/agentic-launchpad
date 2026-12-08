package report

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSendPostsWithBearerToken(t *testing.T) {
	var got map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/v1/clusters/rke2-dev/status" {
			t.Errorf("unexpected %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer secret-token" {
			t.Errorf("auth header %q", r.Header.Get("Authorization"))
		}
		_ = json.NewDecoder(r.Body).Decode(&got)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL + "/", Cluster: "rke2-dev", Token: func() (string, error) { return "secret-token", nil }}
	if _, err := c.Send(context.Background(), map[string]string{"cluster": "rke2-dev"}); err != nil {
		t.Fatal(err)
	}
	if got["cluster"] != "rke2-dev" {
		t.Fatalf("body %v", got)
	}
}

func TestSendReportsErrors(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "unknown cluster", http.StatusForbidden)
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, Cluster: "x"}
	if _, err := c.Send(context.Background(), struct{}{}); err == nil {
		t.Fatal("expected an error")
	}
}

func TestSendReadsCompatibility(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		_, _ = w.Write([]byte(`{"stored":1,"agent":{"compatibility":"outdated","controlPlaneVersion":"1.4.0"}}`))
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, Cluster: "x"}
	answer, err := c.Send(context.Background(), struct{}{})
	if err != nil {
		t.Fatal(err)
	}
	if answer.Agent.Compatibility != "outdated" || answer.Agent.ControlPlaneVersion != "1.4.0" {
		t.Fatalf("answer %+v", answer)
	}
}
