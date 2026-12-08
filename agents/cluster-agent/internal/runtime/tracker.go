package runtime

import (
	"time"
)

// Counts is what one signal says about one namespace over the window.
type Counts struct {
	// Totals by key (requests, drop:ingress, finding:<policy>).
	Totals map[string]float64
	// LastIncrease is when each key last went up, where it is known.
	LastIncrease map[string]time.Time
}

func (c *Counts) add(key string, v float64, at time.Time) {
	if c.Totals == nil {
		c.Totals = map[string]float64{}
	}
	c.Totals[key] += v
	if v > 0 {
		c.seen(key, at)
	}
}

// seen records that key went up at the given time.
func (c *Counts) seen(key string, at time.Time) {
	if !at.IsZero() {
		if c.LastIncrease == nil {
			c.LastIncrease = map[string]time.Time{}
		}
		if at.After(c.LastIncrease[key]) {
			c.LastIncrease[key] = at
		}
	}
}

// Observation is one signal's answer for every namespace, plus how much of the
// window it actually covers. Coverage below the window means counts are a
// lower bound: the agent started, or the source was unreachable, recently.
type Observation struct {
	ByNamespace map[string]*Counts
	Coverage    time.Duration
}

type bucket struct {
	start time.Time
	count float64
}

type tracked struct {
	buckets      []bucket
	lastIncrease time.Time
}

type seriesState struct {
	value float64
	hits  []Hit
	seen  time.Time
}

// Tracker turns cumulative counters scraped from exporters into increases
// over a sliding window. It keeps a few dozen buckets per namespace and key,
// in memory only: after a restart coverage starts again from zero.
type Tracker struct {
	Window time.Duration
	// MaxGap is the longest time between observations that still counts as
	// continuous coverage. Default three minutes.
	MaxGap time.Duration

	series map[string]*seriesState
	counts map[Hit]*tracked
	since  time.Time
	lastAt time.Time
}

// Observed is one scraped series with the environments it maps to.
type Observed struct {
	Key   string
	Value float64
	Hits  []Hit
}

func (t *Tracker) bucketSize() time.Duration {
	size := t.Window / 48
	if size < time.Minute {
		size = time.Minute
	}
	return size
}

func (t *Tracker) maxGap() time.Duration {
	if t.MaxGap > 0 {
		return t.MaxGap
	}
	return 3 * time.Minute
}

// Gap records that the source could not be read, so the next observation
// starts a new baseline instead of attributing the gap's increases to a moment.
func (t *Tracker) Gap() {
	t.lastAt = time.Time{}
}

// Observe records one complete scrape.
func (t *Tracker) Observe(now time.Time, observed []Observed) {
	if t.series == nil {
		t.series = map[string]*seriesState{}
		t.counts = map[Hit]*tracked{}
	}
	baseline := t.lastAt.IsZero() || now.Sub(t.lastAt) > t.maxGap() || now.Before(t.lastAt)
	if baseline {
		t.since = now
	}
	for _, o := range observed {
		prev, known := t.series[o.Key]
		t.series[o.Key] = &seriesState{value: o.Value, hits: o.Hits, seen: now}
		if baseline {
			continue
		}
		delta := o.Value
		if known {
			delta = o.Value - prev.value
			if delta < 0 {
				delta = o.Value // the exporter restarted and its counter reset
			}
		}
		if delta <= 0 {
			continue
		}
		for _, h := range o.Hits {
			t.record(h, now, delta)
		}
	}
	t.lastAt = now
	t.prune(now)
}

func (t *Tracker) record(h Hit, now time.Time, delta float64) {
	tr := t.counts[h]
	if tr == nil {
		tr = &tracked{}
		t.counts[h] = tr
	}
	start := now.Truncate(t.bucketSize())
	if n := len(tr.buckets); n > 0 && tr.buckets[n-1].start.Equal(start) {
		tr.buckets[n-1].count += delta
	} else {
		tr.buckets = append(tr.buckets, bucket{start: start, count: delta})
	}
	tr.lastIncrease = now
}

func (t *Tracker) prune(now time.Time) {
	cutoff := now.Add(-t.Window)
	for h, tr := range t.counts {
		i := 0
		for i < len(tr.buckets) && !tr.buckets[i].start.Add(t.bucketSize()).After(cutoff) {
			i++
		}
		tr.buckets = tr.buckets[i:]
		if len(tr.buckets) == 0 && tr.lastIncrease.Before(cutoff) {
			delete(t.counts, h)
		}
	}
	for key, s := range t.series {
		if s.seen.Before(cutoff) {
			delete(t.series, key)
		}
	}
}

// Result sums the window for every namespace with any data.
func (t *Tracker) Result(now time.Time) Observation {
	obs := Observation{ByNamespace: map[string]*Counts{}}
	if !t.since.IsZero() && !t.lastAt.IsZero() {
		obs.Coverage = min(now.Sub(t.since), t.Window)
	}
	cutoff := now.Add(-t.Window)
	for h, tr := range t.counts {
		c := obs.ByNamespace[h.Namespace]
		if c == nil {
			c = &Counts{}
			obs.ByNamespace[h.Namespace] = c
		}
		total := 0.0
		for _, b := range tr.buckets {
			if b.start.Add(t.bucketSize()).After(cutoff) {
				total += b.count
			}
		}
		last := time.Time{}
		if tr.lastIncrease.After(cutoff) {
			last = tr.lastIncrease
		}
		c.add(h.Key, total, last)
	}
	return obs
}
