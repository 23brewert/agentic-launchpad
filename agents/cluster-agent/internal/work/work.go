// Package work fetches requests the control plane leaves for this agent,
// such as reading pod logs, runs them and posts the results back. The agent
// only ever calls out: it long-polls for work instead of listening.
package work

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"sync"
	"time"

	"github.com/23brewert/agentic-launchpad/agents/cluster-agent/internal/report"
)

// Item is one request from the control plane.
type Item struct {
	ID      string          `json:"id"`
	Kind    string          `json:"kind"`
	Request json.RawMessage `json:"request"`
}

// Handler runs one kind of request and returns what to send back.
type Handler func(ctx context.Context, request json.RawMessage) (any, error)

// Poller long-polls the control plane for work.
type Poller struct {
	Client   *report.Client
	Handlers map[string]Handler
	Log      *slog.Logger
	// Wait is how long the control plane may hold a poll open. Default 20s.
	Wait time.Duration
	// Timeout bounds one request's handler. Default 15s.
	Timeout time.Duration
	// Backoff after a failed poll. Default 5s.
	Backoff time.Duration
}

func (p *Poller) path() string {
	return "/api/v1/clusters/" + url.PathEscape(p.Client.Cluster) + "/agent/requests"
}

// Run polls until ctx ends. Each request runs in its own goroutine.
func (p *Poller) Run(ctx context.Context) {
	wait := orDefault(p.Wait, 20*time.Second)
	backoff := orDefault(p.Backoff, 5*time.Second)
	var running sync.WaitGroup
	defer running.Wait()
	for ctx.Err() == nil {
		items, err := p.poll(ctx, wait)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			p.Log.Debug("polling for work", "error", err)
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			continue
		}
		for _, item := range items {
			running.Add(1)
			go func() {
				defer running.Done()
				p.handle(ctx, item)
			}()
		}
	}
}

func (p *Poller) poll(ctx context.Context, wait time.Duration) ([]Item, error) {
	path := fmt.Sprintf("%s?wait=%d", p.path(), int(wait.Seconds()))
	resp, err := p.Client.Do(ctx, http.MethodGet, path, nil, wait+15*time.Second)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		// A control plane without the work routes: try again later.
		return nil, fmt.Errorf("control plane has no work queue")
	}
	if err := report.CheckStatus(resp); err != nil {
		return nil, err
	}
	var body struct {
		Items []Item `json:"items"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&body); err != nil {
		return nil, err
	}
	return body.Items, nil
}

func (p *Poller) handle(ctx context.Context, item Item) {
	answer := map[string]any{}
	handler, ok := p.Handlers[item.Kind]
	if !ok {
		answer["error"] = fmt.Sprintf("this agent does not handle %q requests; upgrade it", item.Kind)
	} else {
		runCtx, cancel := context.WithTimeout(ctx, orDefault(p.Timeout, 15*time.Second))
		result, err := handler(runCtx, item.Request)
		cancel()
		if err != nil {
			answer["error"] = err.Error()
		} else {
			answer["result"] = result
		}
	}
	resp, err := p.Client.Do(ctx, http.MethodPost, p.path()+"/"+url.PathEscape(item.ID), answer, 30*time.Second)
	if err != nil {
		p.Log.Warn("answering request", "kind", item.Kind, "id", item.ID, "error", err)
		return
	}
	defer resp.Body.Close()
	if err := report.CheckStatus(resp); err != nil {
		p.Log.Warn("answering request", "kind", item.Kind, "id", item.ID, "error", err)
		return
	}
	p.Log.Info("answered request", "kind", item.Kind, "id", item.ID, "failed", answer["error"] != nil)
}

func orDefault(d, fallback time.Duration) time.Duration {
	if d > 0 {
		return d
	}
	return fallback
}
