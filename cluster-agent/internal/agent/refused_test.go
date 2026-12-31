package agent

import (
	"context"
	"crypto/ed25519"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// dop answers every call with status and body; the test counts the calls.
func fakeDop(t *testing.T, status int, body string) (*Link, *atomic.Int32) {
	t.Helper()
	var n atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.Add(1)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)
	_, key, _ := ed25519.GenerateKey(nil)
	return NewLink(Identity{Cluster: "c_0123456789abcdef", Key: key, URL: srv.URL}), &n
}

func TestRefusedIdentityIsItsOwnError(t *testing.T) {
	cases := []struct {
		status  int
		body    string
		refused bool
	}{
		{403, `{"error":"unknown cluster: this dop does not know the cluster id of the agent","code":"refused"}`, true},
		{403, `{"error":"the signature does not verify with the identity of this cluster","code":"refused"}`, true},
		{403, `{"error":"forbidden by a proxy"}`, false},                            // not dop's word: retried
		{401, `{"error":"the time of the call is more than 5 minutes off"}`, false}, // clock skew: retried
		{401, `{"error":"this nonce was used already"}`, false},
		{503, `{"error":"the store is away"}`, false},
	}
	for _, c := range cases {
		l, _ := fakeDop(t, c.status, c.body)
		_, err := l.Hello(context.Background(), Hello{Agent: "test"})
		var r *IdentityRefused
		if got := errors.As(err, &r); got != c.refused {
			t.Errorf("%d %s: refused=%v (%v)", c.status, c.body, got, err)
		}
		if errors.Is(err, ErrRemoved) {
			t.Errorf("%d: read as removed", c.status)
		}
	}
}

func testAgent(t *testing.T, l *Link) *Agent {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/token", []byte("t"), 0o600); err != nil {
		t.Fatal(err)
	}
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `{"gitVersion":"v1.31.0"}`)
	}))
	t.Cleanup(api.Close)
	k, err := NewKube(api.URL, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	return &Agent{Kube: k, Link: l, Log: log.New(io.Discard, "", 0)}
}

// A definite refusal ends Run at once (main exits 1); a transient error keeps retrying with backoff.
func TestRunEndsOnRefusedRetriesOnSkew(t *testing.T) {
	l, n := fakeDop(t, 403, `{"error":"unknown cluster","code":"refused"}`)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	err := testAgent(t, l).Run(ctx)
	var r *IdentityRefused
	if !errors.As(err, &r) || n.Load() != 1 {
		t.Fatalf("Run: %v after %d calls; want IdentityRefused after 1", err, n.Load())
	}
	if !strings.Contains(err.Error(), "unknown cluster") {
		t.Errorf("the reason is lost: %v", err)
	}

	l, n = fakeDop(t, 401, `{"error":"the time of the call is more than 5 minutes off"}`)
	ctx, cancel = context.WithTimeout(context.Background(), 2500*time.Millisecond)
	defer cancel()
	if err := testAgent(t, l).Run(ctx); err != nil {
		t.Fatalf("skew: Run ended with %v; want a retry until the context ends", err)
	}
	if n.Load() < 2 {
		t.Fatalf("skew: %d calls; want retries", n.Load())
	}
}
