package agent

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math/rand/v2"
	"os"
	"runtime"
	"sync"
	"time"
)

// Agent ties the link and the reader together.
type Agent struct {
	Kube  *Kube
	Link  *Link
	Log   *log.Logger
	Alive string // a file touched while the loop runs (the liveness probe reads it)

	mu           sync.Mutex
	pending      []Result
	wake         chan struct{}
	invEvery     time.Duration
	eventsEvery  time.Duration
	lastHash     string
	lastFull     time.Time
	seen         map[string]string
	started      time.Time
	kubernetes   string
	sessionStart time.Time
}

// Run works until ctx ends, dop removes the cluster (ErrRemoved) or refuses its identity (*IdentityRefused).
func (a *Agent) Run(ctx context.Context) error {
	a.wake = make(chan struct{}, 1)
	a.seen = map[string]string{}
	a.started = time.Now()
	a.invEvery, a.eventsEvery = 60*time.Second, 15*time.Second
	backoff := time.Second
	for ctx.Err() == nil {
		err := a.session(ctx)
		var refused *IdentityRefused
		if errors.Is(err, ErrRemoved) || errors.As(err, &refused) {
			a.Log.Print(err)
			return err
		}
		if ctx.Err() != nil {
			return nil
		}
		wait := backoff + time.Duration(rand.Int64N(int64(backoff/2)+1))
		a.Log.Printf("link: %v; again in %s", err, wait.Round(time.Second))
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(wait):
		}
		if backoff *= 2; backoff > time.Minute {
			backoff = time.Minute
		}
		if time.Since(a.sessionStart) > 5*time.Minute {
			backoff = time.Second // a session that worked a while resets the backoff
		}
	}
	return nil
}

func (a *Agent) hello(ctx context.Context) error {
	if a.kubernetes == "" {
		if ans, err := a.Kube.Get(ctx, "/version"); err == nil && ans.Status == 200 {
			a.kubernetes = jsonField(ans.Body, "gitVersion")
		}
	}
	h, err := a.Link.Hello(ctx, Hello{Agent: Version, Kubernetes: a.kubernetes, Namespaces: append([]string{}, a.Kube.Scope()...), Platform: runtime.GOOS + "/" + runtime.GOARCH})
	if err != nil {
		return err
	}
	if h.InventorySec >= 15 {
		a.invEvery = time.Duration(h.InventorySec) * time.Second
	}
	if h.EventsSec >= 5 {
		a.eventsEvery = time.Duration(h.EventsSec) * time.Second
	}
	a.sessionStart = time.Now()
	a.lastHash = "" // a new session always gets the whole picture first
	a.Log.Printf("connected to dop as cluster %s (session key until %s)", h.Name, time.UnixMilli(h.SessionUntil).UTC().Format(time.RFC3339))
	return nil
}

// session: one hello, then poll and report until an error.
func (a *Agent) session(ctx context.Context) error {
	if err := a.hello(ctx); err != nil {
		return err
	}
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	var wg sync.WaitGroup
	wg.Add(2)
	go func() { defer wg.Done(); cancel(a.reporter(ctx)) }()
	go func() { defer wg.Done(); cancel(a.poller(ctx)) }()
	wg.Wait()
	return context.Cause(ctx)
}

func (a *Agent) touch() {
	if a.Alive != "" {
		now := time.Now()
		if err := os.Chtimes(a.Alive, now, now); err != nil {
			_ = os.WriteFile(a.Alive, nil, 0o600)
		}
	}
}

func (a *Agent) poller(ctx context.Context) error {
	sem := make(chan struct{}, 4)
	for ctx.Err() == nil {
		if a.Link.SessionDue() {
			if err := a.hello(ctx); err != nil {
				return err
			}
		}
		w, err := a.Link.Poll(ctx)
		if errors.Is(err, ErrSession) {
			if err := a.hello(ctx); err != nil {
				return err
			}
			continue
		}
		if err != nil {
			return err
		}
		a.touch()
		if w.Rotate {
			if err := a.hello(ctx); err != nil {
				return err
			}
		}
		for _, q := range w.Queries {
			sem <- struct{}{}
			go func(q QueryIn) {
				defer func() { <-sem }()
				a.answer(ctx, q)
			}(q)
		}
	}
	return ctx.Err()
}

func (a *Agent) answer(ctx context.Context, q QueryIn) {
	t0 := time.Now()
	r := Result{ID: q.ID}
	ans, err := a.Kube.Get(ctx, q.Path)
	switch {
	case errors.Is(err, ErrRefused):
		r.Refused = err.Error()
	case err != nil:
		r.Error = err.Error()
	default:
		r.Answer = &ans
	}
	r.Ms = time.Since(t0).Milliseconds()
	a.mu.Lock()
	a.pending = append(a.pending, r)
	a.mu.Unlock()
	select {
	case a.wake <- struct{}{}:
	default:
	}
}

func (a *Agent) reporter(ctx context.Context) error {
	inv := time.NewTimer(0)
	ev := time.NewTimer(2 * time.Second)
	defer inv.Stop()
	defer ev.Stop()
	since := time.Now().Add(-15 * time.Minute) // the first report brings the last quarter of an hour
	for {
		var r Report
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-a.wake:
		case <-inv.C:
			i := a.Kube.ReadInventory(ctx)
			// a picture that did not change goes again every 10 minutes; in between only a heartbeat
			if i.Hash != a.lastHash || time.Since(a.lastFull) > 10*time.Minute {
				r.Inventory = i
			}
			inv.Reset(a.invEvery)
		case <-ev.C:
			e, err := a.Kube.Events(ctx, a.seen, since)
			if err != nil {
				r.Errors = append(r.Errors, fmt.Sprintf("events: %v", err))
			} else {
				r.Events = e
			}
			since = time.Time{}
			ev.Reset(a.eventsEvery)
		}
		a.mu.Lock()
		r.Results, a.pending = a.pending, nil
		a.mu.Unlock()
		if err := a.Link.Report(ctx, r); err != nil {
			a.mu.Lock()
			a.pending = append(r.Results, a.pending...)
			a.mu.Unlock()
			return err
		}
		if r.Inventory != nil {
			a.lastHash, a.lastFull = r.Inventory.Hash, time.Now()
		}
		a.touch()
	}
}
