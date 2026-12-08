package runtime

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
)

// DNSScheme prefixes a URL whose host is a headless Service: every address it
// resolves to is scraped, so a DaemonSet exporter is read on every node.
const DNSScheme = "dns+"

// Scraper reads exporters over HTTP.
type Scraper struct {
	// Targets are http(s) URLs or dns+http URLs.
	Targets []string
	HTTP    *http.Client
	// Lookup resolves dns+ hosts; net.DefaultResolver when nil.
	Lookup func(ctx context.Context, host string) ([]string, error)
}

// ParseTargets splits a comma-separated list of URLs and checks each one.
func ParseTargets(list string) ([]string, error) {
	var out []string
	for _, raw := range strings.Split(list, ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		u, err := url.Parse(strings.TrimPrefix(raw, DNSScheme))
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("metrics URL %q must be http(s)://host:port/path or dns+http://service:port/path", raw)
		}
		if strings.HasPrefix(raw, DNSScheme) && u.Scheme != "http" {
			return nil, fmt.Errorf("metrics URL %q: dns+ supports http only, the addresses cannot match a certificate", raw)
		}
		out = append(out, raw)
	}
	return out, nil
}

func (s *Scraper) expand(ctx context.Context) ([]string, error) {
	var out []string
	for _, target := range s.Targets {
		if !strings.HasPrefix(target, DNSScheme) {
			out = append(out, target)
			continue
		}
		u, err := url.Parse(strings.TrimPrefix(target, DNSScheme))
		if err != nil {
			return nil, err
		}
		lookup := s.Lookup
		if lookup == nil {
			lookup = net.DefaultResolver.LookupHost
		}
		addrs, err := lookup(ctx, u.Hostname())
		if err != nil {
			return nil, fmt.Errorf("resolving %s: %w", u.Hostname(), err)
		}
		if len(addrs) == 0 {
			return nil, fmt.Errorf("%s resolves to no addresses", u.Hostname())
		}
		sort.Strings(addrs)
		for _, addr := range addrs {
			v := *u
			if port := u.Port(); port != "" {
				v.Host = net.JoinHostPort(addr, port)
			} else {
				v.Host = addr
			}
			out = append(out, v.String())
		}
	}
	return out, nil
}

// Scrape reads every target and returns the samples of the named metrics. Each
// sample carries a __target label so per-exporter counters stay apart. Any
// failing target fails the scrape: partial data would look like a quiet node.
func (s *Scraper) Scrape(ctx context.Context, keep map[string]bool) ([]Sample, error) {
	targets, err := s.expand(ctx)
	if err != nil {
		return nil, err
	}
	client := s.HTTP
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}
	results := make([][]Sample, len(targets))
	errs := make([]error, len(targets))
	var wg sync.WaitGroup
	for i, target := range targets {
		wg.Add(1)
		go func() {
			defer wg.Done()
			results[i], errs[i] = scrapeOne(ctx, client, target, keep)
		}()
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return nil, err
	}
	var out []Sample
	for i, samples := range results {
		for _, sample := range samples {
			sample.Labels["__target"] = targets[i]
			out = append(out, sample)
		}
	}
	return out, nil
}

func scrapeOne(ctx context.Context, client *http.Client, target string, keep map[string]bool) ([]Sample, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "text/plain;version=0.0.4")
	req.Header.Set("User-Agent", "launchpad-cluster-agent")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s answered %s", target, resp.Status)
	}
	samples, err := ParseText(io.LimitReader(resp.Body, 64<<20), keep)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", target, err)
	}
	return samples, nil
}
