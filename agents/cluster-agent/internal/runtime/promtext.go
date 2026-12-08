// Package runtime reads runtime signals for Launchpad environments from
// Prometheus metrics: inbound traffic (Hubble flows or ingress controller
// requests), Tetragon TracingPolicy events and Hubble network policy drops.
//
// Every signal is a counter. The agent either scrapes the exporters directly
// (Hubble metrics on each Cilium agent, Tetragon on each node, or the ingress
// controller) and keeps a short in-memory history, or asks a Prometheus server
// for increase() over the window. Neither path needs Kubernetes RBAC.
package runtime

import (
	"bufio"
	"fmt"
	"io"
	"math"
	"strconv"
	"strings"
)

// Sample is one series value: a metric name, its labels and a number.
type Sample struct {
	Name   string
	Labels map[string]string
	Value  float64
}

// maxLine bounds one exposition line. Real exporters stay far below it.
const maxLine = 64 * 1024

// ParseText reads the Prometheus text exposition format (also accepted from
// OpenMetrics endpoints) and returns the samples of the named metrics only, so
// a large exporter does not cost memory for series nobody reads. A nil or
// empty filter keeps everything.
func ParseText(r io.Reader, keep map[string]bool) ([]Sample, error) {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 4096), maxLine)
	var out []Sample
	lineNo := 0
	for sc.Scan() {
		lineNo++
		line := strings.TrimSpace(sc.Text())
		if line == "" || line[0] == '#' {
			continue
		}
		name, rest := splitName(line)
		if name == "" {
			return nil, fmt.Errorf("line %d: missing metric name", lineNo)
		}
		if len(keep) > 0 && !keep[name] {
			continue
		}
		labels := map[string]string{}
		if strings.HasPrefix(rest, "{") {
			var err error
			labels, rest, err = parseLabels(rest[1:])
			if err != nil {
				return nil, fmt.Errorf("line %d: %w", lineNo, err)
			}
		}
		fields := strings.Fields(rest)
		if len(fields) == 0 {
			return nil, fmt.Errorf("line %d: missing value", lineNo)
		}
		value, err := parseValue(fields[0])
		if err != nil {
			return nil, fmt.Errorf("line %d: %w", lineNo, err)
		}
		out = append(out, Sample{Name: name, Labels: labels, Value: value})
	}
	if err := sc.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

func splitName(line string) (string, string) {
	for i, r := range line {
		if r == '{' || r == ' ' || r == '\t' {
			return line[:i], strings.TrimLeft(line[i:], " \t")
		}
	}
	return line, ""
}

// parseLabels reads `a="x",b="y"}` and returns the remainder after the brace.
func parseLabels(s string) (map[string]string, string, error) {
	labels := map[string]string{}
	for {
		s = strings.TrimLeft(s, " \t,")
		if strings.HasPrefix(s, "}") {
			return labels, s[1:], nil
		}
		eq := strings.IndexByte(s, '=')
		if eq <= 0 {
			return nil, "", fmt.Errorf("malformed label set")
		}
		key := strings.TrimSpace(s[:eq])
		s = strings.TrimLeft(s[eq+1:], " \t")
		if !strings.HasPrefix(s, `"`) {
			return nil, "", fmt.Errorf("label %s: value is not quoted", key)
		}
		var b strings.Builder
		i := 1
		closed := false
		for i < len(s) {
			c := s[i]
			if c == '\\' && i+1 < len(s) {
				switch s[i+1] {
				case 'n':
					b.WriteByte('\n')
				case '\\':
					b.WriteByte('\\')
				case '"':
					b.WriteByte('"')
				default:
					b.WriteByte('\\')
					b.WriteByte(s[i+1])
				}
				i += 2
				continue
			}
			if c == '"' {
				closed = true
				i++
				break
			}
			b.WriteByte(c)
			i++
		}
		if !closed {
			return nil, "", fmt.Errorf("label %s: unterminated value", key)
		}
		labels[key] = b.String()
		s = s[i:]
	}
}

func parseValue(s string) (float64, error) {
	switch s {
	case "+Inf", "Inf":
		return math.Inf(1), nil
	case "-Inf":
		return math.Inf(-1), nil
	case "NaN":
		return math.NaN(), nil
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, fmt.Errorf("value %q is not a number", s)
	}
	return v, nil
}
