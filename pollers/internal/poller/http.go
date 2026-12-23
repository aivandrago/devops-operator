package poller

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// Request is one call to a service.
type Request struct {
	Method  string
	URL     string
	Headers map[string]string
	Body    []byte
	// Timeout of this call (0: the client's default).
	Timeout time.Duration
}

// Response is a whole answer, read into memory (at most MaxBody).
type Response struct {
	Status int
	Header http.Header
	Body   []byte
}

func (r *Response) Get(name string) string { return r.Header.Get(name) }
func (r *Response) OK() bool               { return r.Status >= 200 && r.Status < 300 }

// Fetch makes one call. Redirects are never followed.
type Fetch func(ctx context.Context, r Request) (*Response, error)

// MaxBody is the largest answer read (as through core's egress proxy).
const MaxBody = 32 << 20

// FetchError is a call that got no answer: Node's fetch says "fetch failed" and keeps the reason as its cause.
type FetchError struct {
	// Code is the reason as Node names it (ECONNREFUSED, ENOTFOUND, ECONNRESET, ETIMEDOUT), or empty.
	Code string
	// Timeout: the call's own deadline passed (AbortSignal.timeout).
	Timeout bool
	Err     error
	// Msg replaces "fetch failed" (the egress proxy's refusal says why).
	Msg string
}

func (e *FetchError) Error() string {
	if e.Msg != "" {
		return e.Msg
	}
	if e.Timeout {
		return "The operation was aborted due to timeout"
	}
	return "fetch failed"
}
func (e *FetchError) Unwrap() error { return e.Err }

func codeOf(err error) string {
	var dns *net.DNSError
	switch {
	case errors.As(err, &dns):
		return "ENOTFOUND"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "ECONNREFUSED"
	case errors.Is(err, syscall.ECONNRESET):
		return "ECONNRESET"
	case errors.Is(err, syscall.EHOSTUNREACH):
		return "EHOSTUNREACH"
	case errors.Is(err, syscall.ENETUNREACH):
		return "ENETUNREACH"
	case errors.Is(err, os.ErrDeadlineExceeded):
		return "ETIMEDOUT"
	}
	return ""
}

// client is an http.Client that never follows a redirect.
func client(tr http.RoundTripper) *http.Client {
	return &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func baseTransport() *http.Transport {
	return &http.Transport{
		Proxy:                 nil, // like Node's fetch: no HTTPS_PROXY from the environment
		DialContext:           (&net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: time.Second,
	}
}

// DirectFetch is the plain fetch: straight to the service.
func DirectFetch() Fetch { return doer(client(baseTransport()), 0) }

func doer(c *http.Client, dflt time.Duration) Fetch {
	return func(ctx context.Context, r Request) (*Response, error) {
		to := r.Timeout
		if to == 0 {
			to = dflt
		}
		if to > 0 {
			var cancel context.CancelFunc
			ctx, cancel = context.WithTimeout(ctx, to)
			defer cancel()
		}
		var body io.Reader
		if r.Body != nil {
			body = bytes.NewReader(r.Body)
		}
		req, err := http.NewRequestWithContext(ctx, r.Method, r.URL, body)
		if err != nil {
			return nil, &FetchError{Err: err}
		}
		for k, v := range r.Headers {
			req.Header.Set(k, v)
		}
		res, err := c.Do(req)
		if err != nil {
			return nil, wrapErr(ctx, err, r.Timeout > 0 || dflt > 0)
		}
		defer res.Body.Close()
		b, err := io.ReadAll(io.LimitReader(res.Body, MaxBody+1))
		if err != nil {
			return nil, wrapErr(ctx, err, r.Timeout > 0 || dflt > 0)
		}
		if len(b) > MaxBody {
			return nil, &FetchError{Msg: "the answer is larger than 32 MiB"}
		}
		return &Response{Status: res.StatusCode, Header: res.Header, Body: b}, nil
	}
}

func wrapErr(ctx context.Context, err error, timed bool) error {
	var fe *FetchError
	if errors.As(err, &fe) {
		return fe
	}
	if timed && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return &FetchError{Timeout: true, Err: err}
	}
	if errors.Is(err, context.Canceled) {
		return &FetchError{Msg: "This operation was aborted", Err: err}
	}
	return &FetchError{Code: codeOf(err), Err: err}
}

// ProxyRoute is the egress proxy of the assignment and this pod's sign-in to it.
type ProxyRoute struct {
	URL   string `json:"url"`
	User  string `json:"user"`
	Token string `json:"token"`
}

func (p ProxyRoute) auth() string {
	return "Basic " + base64.StdEncoding.EncodeToString([]byte(p.User+":"+p.Token))
}

func defaultPort(u *url.URL) string {
	if u.Port() != "" {
		return u.Port()
	}
	if u.Scheme == "http" {
		return "80"
	}
	return "443"
}

// tunnel dials target (host:port) through a CONNECT of the proxy; TLS (and its checks) stay end to end.
func tunnel(ctx context.Context, p ProxyRoute, target string, timeout time.Duration) (net.Conn, error) {
	pu, err := url.Parse(p.URL)
	if err != nil {
		return nil, &FetchError{Msg: "the egress proxy address is not a URL"}
	}
	d := net.Dialer{Timeout: timeout}
	c, err := d.DialContext(ctx, "tcp", net.JoinHostPort(pu.Hostname(), defaultPort(pu)))
	if err != nil {
		return nil, &FetchError{Code: codeOf(err), Err: err}
	}
	_ = c.SetDeadline(time.Now().Add(timeout))
	fmt.Fprintf(c, "CONNECT %s HTTP/1.1\r\nHost: %s\r\nProxy-Authorization: %s\r\n\r\n", target, target, p.auth())
	br := bufio.NewReader(c)
	res, err := http.ReadResponse(br, &http.Request{Method: http.MethodConnect})
	if err != nil {
		c.Close()
		if ne, ok := err.(net.Error); ok && ne.Timeout() {
			return nil, &FetchError{Msg: fmt.Sprintf("the egress proxy did not answer in %d s", int(timeout/time.Second))}
		}
		return nil, &FetchError{Code: codeOf(err), Err: err}
	}
	if res.StatusCode != 200 {
		why, _ := io.ReadAll(io.LimitReader(res.Body, 600))
		res.Body.Close()
		c.Close()
		w := strings.TrimSpace(string(why))
		w = jsSlice(w, 300)
		msg := fmt.Sprintf("the egress proxy refused %s: HTTP %d", target, res.StatusCode)
		if w != "" {
			msg += " " + w
		}
		return nil, &FetchError{Msg: msg}
	}
	_ = c.SetDeadline(time.Time{})
	if br.Buffered() > 0 {
		return &bufConn{Conn: c, r: br}, nil
	}
	return c, nil
}

type bufConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufConn) Read(p []byte) (int, error) { return b.r.Read(p) }

// ProxyTransport is a transport whose every connection goes through the proxy: CONNECT for https, an absolute URI
// with the proxy sign-in for plain http. tlsConf: the CA of the Kubernetes API, for its tunnel.
func ProxyTransport(p ProxyRoute, tlsConf *tls.Config) *http.Transport {
	pu, _ := url.Parse(p.URL)
	proxyAddr := ""
	if pu != nil {
		proxyAddr = net.JoinHostPort(pu.Hostname(), defaultPort(pu))
	}
	tr := baseTransport()
	tr.TLSClientConfig = tlsConf
	tr.DisableKeepAlives = true // as the TypeScript agent: keepAlive false
	tr.ForceAttemptHTTP2 = false
	tr.Proxy = func(r *http.Request) (*url.URL, error) {
		if r.URL.Scheme == "http" && pu != nil {
			u := *pu
			u.User = url.UserPassword(p.User, p.Token)
			return &u, nil
		}
		return nil, nil
	}
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr == proxyAddr {
			return (&net.Dialer{Timeout: 15 * time.Second}).DialContext(ctx, network, addr)
		}
		return tunnel(ctx, p, addr, 15*time.Second)
	}
	return tr
}

// ProxyFetch is a fetch through the egress proxy (poller-egress.ts proxyFetch).
func ProxyFetch(p ProxyRoute) Fetch {
	inner := doer(client(ProxyTransport(p, nil)), 30*time.Second)
	return func(ctx context.Context, r Request) (*Response, error) {
		u, err := url.Parse(r.URL)
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") {
			scheme := ""
			if u != nil {
				scheme = u.Scheme + ":"
			}
			return nil, &FetchError{Msg: "only http and https go through the egress proxy, not " + scheme}
		}
		res, err := inner(ctx, r)
		if err != nil {
			var fe *FetchError
			if errors.As(err, &fe) && fe.Timeout {
				return nil, &FetchError{Msg: u.Host + " did not answer in 30 s"}
			}
			return nil, err
		}
		// plain http: the proxy's own refusal (403/407 with its reason)
		if u.Scheme == "http" && (res.Status == 403 || res.Status == 407) && res.Header.Get("Proxy-Authenticate") != "" {
			why := jsSlice(strings.TrimSpace(string(res.Body[:min(len(res.Body), 600)])), 300)
			msg := fmt.Sprintf("the egress proxy refused %s: HTTP %d", u.Host, res.Status)
			if why != "" {
				msg += " " + why
			}
			return nil, &FetchError{Msg: msg}
		}
		if res.Status < 200 || res.Status > 599 {
			res.Status = 502
		}
		return res, nil
	}
}

func itoa(n int) string { return strconv.Itoa(n) }
