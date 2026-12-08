package health

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestProbesAndMetrics(t *testing.T) {
	now := time.Unix(1000, 0)
	s := New("0.1.0", 30*time.Second, true, func() time.Time { return now })
	h := s.Handler()
	get := func(path string) (int, string) {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		return rec.Code, rec.Body.String()
	}
	if code, _ := get("/healthz"); code != 200 {
		t.Errorf("live at start = %d", code)
	}
	if code, body := get("/readyz"); code != 503 || !strings.Contains(body, "no successful report") {
		t.Errorf("ready before first report = %d %s", code, body)
	}
	s.Synced(nil, nil, 3, "supported", true)
	if code, _ := get("/readyz"); code != 200 {
		t.Errorf("ready after report = %d", code)
	}
	now = now.Add(time.Minute)
	s.Synced(nil, errors.New("503"), 3, "", false)
	now = now.Add(2 * time.Minute)
	if code, _ := get("/readyz"); code != 503 {
		t.Errorf("ready with stale report = %d", code)
	}
	if code, _ := get("/healthz"); code != 200 {
		t.Errorf("live while syncing = %d", code)
	}
	now = now.Add(5 * time.Minute)
	if code, body := get("/healthz"); code != 503 || !strings.Contains(body, "no sync for") {
		t.Errorf("live when stuck = %d %s", code, body)
	}
	_, metrics := get("/metrics")
	for _, want := range []string{
		`launchpad_agent_info{version="0.1.0",compatibility="supported"} 1`,
		"launchpad_agent_syncs_total 2",
		"launchpad_agent_report_errors_total 1",
		"launchpad_agent_last_capacity_timestamp_seconds 1000",
		"launchpad_agent_environments 3",
	} {
		if !strings.Contains(metrics, want) {
			t.Errorf("metrics missing %q:\n%s", want, metrics)
		}
	}
}
