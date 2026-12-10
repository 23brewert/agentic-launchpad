// Package report sends cluster status to the Launchpad control plane.
package report

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Client posts status reports for one cluster.
type Client struct {
	// BaseURL of the Launchpad API, for example https://launchpad.example.com.
	BaseURL string
	Cluster string
	// Token returns the agent's bearer token. It is read on every call so a
	// rotated token file is picked up without a restart.
	Token func() (string, error)
	HTTP  *http.Client
}

// Path returns the status endpoint for a cluster.
func Path(cluster string) string {
	return "/api/v1/clusters/" + url.PathEscape(cluster) + "/status"
}

// Answer is what the control plane says about a report it accepted.
type Answer struct {
	Agent struct {
		// Compatibility of this agent with the control plane: supported,
		// outdated, ahead or unknown (docs/upgrading.md#version-compatibility).
		Compatibility string `json:"compatibility"`
		// ControlPlaneVersion is the version of Launchpad that answered.
		ControlPlaneVersion string `json:"controlPlaneVersion"`
	} `json:"agent"`
}

// Send posts one report. Any non-2xx answer is an error.
// Do sends one authenticated request to the control plane. body may be nil.
// The caller closes the response body.
func (c *Client) Do(ctx context.Context, method, path string, body any, timeout time.Duration) (*http.Response, error) {
	var reader io.Reader
	if body != nil {
		payload, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(payload)
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(c.BaseURL, "/")+path, reader)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("User-Agent", "launchpad-cluster-agent")
	if c.Token != nil {
		token, err := c.Token()
		if err != nil {
			return nil, fmt.Errorf("reading agent token: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	httpClient := c.HTTP
	if httpClient == nil {
		httpClient = &http.Client{}
	}
	// A per-call timeout, so a long poll can outlast the default client timeout.
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	resp, err := httpClient.Do(req.WithContext(callCtx))
	if err != nil {
		cancel()
		return nil, err
	}
	resp.Body = cancelOnClose{resp.Body, cancel}
	return resp, nil
}

type cancelOnClose struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (c cancelOnClose) Close() error {
	err := c.ReadCloser.Close()
	c.cancel()
	return err
}

// CheckStatus turns a non-2xx answer into an error with the start of its body.
func CheckStatus(resp *http.Response) error {
	if resp.StatusCode/100 == 2 {
		return nil
	}
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	return fmt.Errorf("control plane answered %s: %s", resp.Status, strings.TrimSpace(string(msg)))
}

func (c *Client) Send(ctx context.Context, body any) (Answer, error) {
	var answer Answer
	resp, err := c.Do(ctx, http.MethodPost, Path(c.Cluster), body, 15*time.Second)
	if err != nil {
		return answer, err
	}
	defer resp.Body.Close()
	if err := CheckStatus(resp); err != nil {
		return answer, err
	}
	// Older control planes answer without the agent block; that is not an error.
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&answer)
	return answer, nil
}
