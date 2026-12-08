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
func (c *Client) Send(ctx context.Context, body any) (Answer, error) {
	var answer Answer
	payload, err := json.Marshal(body)
	if err != nil {
		return answer, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(c.BaseURL, "/")+Path(c.Cluster), bytes.NewReader(payload))
	if err != nil {
		return answer, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "launchpad-cluster-agent")
	if c.Token != nil {
		token, err := c.Token()
		if err != nil {
			return answer, fmt.Errorf("reading agent token: %w", err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
	}
	httpClient := c.HTTP
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 15 * time.Second}
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return answer, err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return answer, fmt.Errorf("control plane answered %s: %s", resp.Status, strings.TrimSpace(string(msg)))
	}
	// Older control planes answer without the agent block; that is not an error.
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&answer)
	return answer, nil
}
