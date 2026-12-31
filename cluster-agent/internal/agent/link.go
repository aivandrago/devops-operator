package agent

// The link to dop (SPEC §5.10.16): outbound HTTPS only. hello is signed with the identity key from the mounted
// Secret and registers a session key made in memory; poll and report are signed with the session key.
//   signature = Ed25519("dca1\n" METHOD "\n" call "\n" time "\n" nonce "\n" hex(sha256(body)))

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

var b64 = base64.RawURLEncoding

// ErrRemoved: dop answered 410, the cluster was removed there.
var ErrRemoved = errors.New("dop removed this cluster (410): the agent stops")

// IdentityRefused: dop refused the identity of this agent for good (403, code "refused"): the cluster id is not
// known there, or the identity key does not verify. A retry cannot change that answer, so the agent ends (exit 1)
// instead of retrying for ever. A clock that is off, a nonce twice or a session key dop forgot stay 401: those retry.
type IdentityRefused struct{ Reason string }

func (e *IdentityRefused) Error() string {
	return "dop refused the identity of this agent (403): " + e.Reason + "; the agent stops (install it again with a new code)"
}

// ErrSession: the session key is not known (any more): say hello again.
var ErrSession = errors.New("dop does not know this session key")

// Identity is the mounted Secret: the cluster id, the identity key and the address of dop.
type Identity struct {
	Cluster string
	Key     ed25519.PrivateKey
	URL     string
}

// ReadIdentity reads the files cluster, identity (base64url Ed25519 seed) and url of dir.
func ReadIdentity(dir string) (Identity, error) {
	rd := func(n string) (string, error) {
		b, err := os.ReadFile(dir + "/" + n)
		return strings.TrimSpace(string(b)), err
	}
	id := Identity{}
	var err error
	if id.Cluster, err = rd("cluster"); err != nil {
		return id, err
	}
	seed, err := rd("identity")
	if err != nil {
		return id, err
	}
	s, err := b64.DecodeString(seed)
	if err != nil || len(s) != ed25519.SeedSize {
		return id, errors.New("identity is not a base64url Ed25519 seed")
	}
	id.Key = ed25519.NewKeyFromSeed(s)
	if id.URL, err = rd("url"); err != nil {
		return id, err
	}
	if err := CheckURL(id.URL); err != nil {
		return id, err
	}
	return id, nil
}

// CheckURL: dop is reached over https (plain http only to this machine, for tests), never at the API server.
func CheckURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return fmt.Errorf("the address of dop %q is not a plain https address", raw)
	}
	h := u.Hostname()
	local := h == "127.0.0.1" || h == "localhost" || h == "::1"
	if u.Scheme != "https" && !(u.Scheme == "http" && (local || os.Getenv("DCA_ALLOW_HTTP") == "1")) {
		return fmt.Errorf("the address of dop must be https, not %s", u.Scheme)
	}
	if k := os.Getenv("KUBERNETES_SERVICE_HOST"); k != "" && h == k || strings.HasPrefix(h, "kubernetes.default") {
		return errors.New("the address of dop is the API server of this cluster")
	}
	return nil
}

// Link is the client of dop.
type Link struct {
	id      Identity
	base    string
	client  *http.Client
	mu      sync.Mutex
	session ed25519.PrivateKey
	until   time.Time
	now     func() time.Time
}

// NewLink makes the client. The answer of dop is capped; redirects are not followed.
func NewLink(id Identity) *Link {
	return &Link{id: id, base: strings.TrimRight(id.URL, "/") + "/api/cluster-agent/v1/", now: time.Now,
		client: &http.Client{Timeout: 45 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

// Canonical is the signed text of a call.
func Canonical(method, call string, at int64, nonce string, body []byte) []byte {
	h := sha256.Sum256(body)
	return []byte("dca1\n" + method + "\n" + call + "\n" + strconv.FormatInt(at, 10) + "\n" + nonce + "\n" + hex.EncodeToString(h[:]))
}

func (l *Link) call(ctx context.Context, call string, key ed25519.PrivateKey, kind string, in, out any) error {
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, l.base+call, bytes.NewReader(body))
	if err != nil {
		return err
	}
	at := l.now().UnixMilli()
	n := make([]byte, 16)
	_, _ = rand.Read(n)
	nonce := b64.EncodeToString(n)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "dop-cluster-agent/"+Version)
	req.Header.Set("X-DCA-Cluster", l.id.Cluster)
	req.Header.Set("X-DCA-Key", kind)
	req.Header.Set("X-DCA-Time", strconv.FormatInt(at, 10))
	req.Header.Set("X-DCA-Nonce", nonce)
	req.Header.Set("X-DCA-Sig", b64.EncodeToString(ed25519.Sign(key, Canonical(http.MethodPost, call, at, nonce, body))))
	res, err := l.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	ans, _ := io.ReadAll(io.LimitReader(res.Body, 4<<20))
	switch {
	case res.StatusCode == http.StatusGone:
		return ErrRemoved
	case res.StatusCode == http.StatusUnauthorized && kind == "session":
		return ErrSession
	case res.StatusCode/100 != 2:
		msg := strings.TrimSpace(string(ans))
		var e struct {
			Error string
			Code  string
		}
		_ = json.Unmarshal(ans, &e)
		if e.Error != "" {
			msg = e.Error
		}
		if len(msg) > 300 {
			msg = msg[:300]
		}
		// only dop's own word ends the agent: a 403 from a proxy in between (no code) is retried like any error
		if res.StatusCode == http.StatusForbidden && e.Code == "refused" {
			return &IdentityRefused{Reason: msg}
		}
		return fmt.Errorf("dop answered %d to %s: %s", res.StatusCode, call, msg)
	}
	if out != nil && len(ans) > 0 {
		return json.Unmarshal(ans, out)
	}
	return nil
}

// Hello says who the agent is and registers a new session key.
type Hello struct {
	Agent      string   `json:"agent"`
	Kubernetes string   `json:"kubernetes,omitempty"`
	Namespaces []string `json:"namespaces"`
	SessionKey string   `json:"sessionKey"`
	Platform   string   `json:"platform"`
}

// HelloAnswer is what dop says back.
type HelloAnswer struct {
	Name         string `json:"name"`
	SessionUntil int64  `json:"sessionUntil"`
	InventorySec int    `json:"inventorySec"`
	EventsSec    int    `json:"eventsSec"`
}

// Hello makes a fresh session key and registers it.
func (l *Link) Hello(ctx context.Context, h Hello) (HelloAnswer, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return HelloAnswer{}, err
	}
	h.SessionKey = b64.EncodeToString(priv.Public().(ed25519.PublicKey))
	var a HelloAnswer
	if err := l.call(ctx, "hello", l.id.Key, "identity", h, &a); err != nil {
		return a, err
	}
	l.mu.Lock()
	l.session, l.until = priv, time.UnixMilli(a.SessionUntil)
	l.mu.Unlock()
	return a, nil
}

// SessionDue: no session key yet, or it ends within the hour.
func (l *Link) SessionDue() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.session == nil || l.now().Add(time.Hour).After(l.until)
}

func (l *Link) sessionKey() ed25519.PrivateKey {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.session
}

// Work is one poll answer.
type Work struct {
	Queries []QueryIn `json:"queries"`
	Rotate  bool      `json:"rotate,omitempty"`
}

// QueryIn is one read dop asks for.
type QueryIn struct {
	ID   string `json:"id"`
	Path string `json:"path"`
}

// Poll waits for work (dop holds the call up to 25 s).
func (l *Link) Poll(ctx context.Context) (Work, error) {
	var w Work
	err := l.call(ctx, "poll", l.sessionKey(), "session", map[string]any{}, &w)
	return w, err
}

// Report sends what the agent saw and the answers to queries.
func (l *Link) Report(ctx context.Context, r Report) error {
	k := l.sessionKey()
	if k == nil {
		return ErrSession
	}
	return l.call(ctx, "report", k, "session", r, nil)
}
