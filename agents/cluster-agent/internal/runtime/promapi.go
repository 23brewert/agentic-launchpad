package runtime

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// PromAPI runs instant queries against a Prometheus-compatible HTTP API
// (Prometheus, Thanos, Mimir, VictoriaMetrics).
type PromAPI struct {
	BaseURL string
	// Token returns an optional bearer token, read on every call.
	Token func() (string, error)
	HTTP  *http.Client
}

type promResponse struct {
	Status    string `json:"status"`
	ErrorType string `json:"errorType"`
	Error     string `json:"error"`
	Data      struct {
		ResultType string            `json:"resultType"`
		Result     []json.RawMessage `json:"result"`
	} `json:"data"`
}

type promVectorItem struct {
	Metric map[string]string `json:"metric"`
	Value  [2]any            `json:"value"`
}

// Query runs one instant query and returns its vector.
func (p *PromAPI) Query(ctx context.Context, query string, at time.Time) ([]Sample, error) {
	form := url.Values{"query": {query}}
	if !at.IsZero() {
		form.Set("time", strconv.FormatFloat(float64(at.UnixMilli())/1000, 'f', 3, 64))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(p.BaseURL, "/")+"/api/v1/query", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("User-Agent", "launchpad-cluster-agent")
	if p.Token != nil {
		token, err := p.Token()
		if err != nil {
			return nil, fmt.Errorf("reading Prometheus token: %w", err)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
	}
	client := p.HTTP
	if client == nil {
		client = &http.Client{Timeout: 20 * time.Second}
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	return ParseQueryResponse(io.LimitReader(resp.Body, 16<<20), resp.StatusCode)
}

// ParseQueryResponse reads a /api/v1/query answer. Only vectors are accepted.
func ParseQueryResponse(r io.Reader, status int) ([]Sample, error) {
	var body promResponse
	if err := json.NewDecoder(r).Decode(&body); err != nil {
		return nil, fmt.Errorf("Prometheus answered %d with unreadable JSON: %w", status, err)
	}
	if body.Status != "success" {
		return nil, fmt.Errorf("Prometheus query failed (%d %s): %s", status, body.ErrorType, body.Error)
	}
	if body.Data.ResultType != "vector" {
		return nil, fmt.Errorf("Prometheus returned a %s, expected a vector", body.Data.ResultType)
	}
	out := make([]Sample, 0, len(body.Data.Result))
	for _, raw := range body.Data.Result {
		var item promVectorItem
		if err := json.Unmarshal(raw, &item); err != nil {
			return nil, err
		}
		s, ok := item.Value[1].(string)
		if !ok {
			return nil, fmt.Errorf("Prometheus sample value is not a string")
		}
		v, err := parseValue(s)
		if err != nil {
			return nil, err
		}
		labels := item.Metric
		if labels == nil {
			labels = map[string]string{}
		}
		out = append(out, Sample{Name: labels["__name__"], Labels: labels, Value: v})
	}
	return out, nil
}

// promDuration renders a Go duration as a PromQL duration (whole seconds).
func promDuration(d time.Duration) string {
	secs := int64(d / time.Second)
	if secs < 1 {
		secs = 1
	}
	if secs%3600 == 0 {
		return fmt.Sprintf("%dh", secs/3600)
	}
	if secs%60 == 0 {
		return fmt.Sprintf("%dm", secs/60)
	}
	return fmt.Sprintf("%ds", secs)
}

// IncreaseQuery sums a signal's increase over the window by its labels.
func IncreaseQuery(s Signal, window time.Duration) string {
	return fmt.Sprintf("sum by (%s) (increase(%s[%s]))", strings.Join(s.GroupBy, ", "), s.selector(), promDuration(window))
}

// LastIncreaseQuery finds, per label set, the last 5-minute step within the
// window in which the counter went up. Its value is a Unix timestamp.
func LastIncreaseQuery(s Signal, window time.Duration) string {
	by := strings.Join(s.GroupBy, ", ")
	return fmt.Sprintf("max_over_time((timestamp(sum by (%s) (increase(%s[5m])) > 0))[%s:5m])", by, s.selector(), promDuration(window))
}
