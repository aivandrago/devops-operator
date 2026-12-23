package poller

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// a small egress proxy: CONNECT for https, absolute URIs for http, the Proxy-Authorization of the pod checked, one
// host allowed
func fakeProxy(t *testing.T, allow string) (*httptest.Server, *[]string) {
	var mu sync.Mutex
	seen := []string{}
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte("poller-p:tok-123456"))
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seen = append(seen, r.Method+" "+r.RequestURI)
		mu.Unlock()
		if r.Header.Get("Proxy-Authorization") != want {
			w.Header().Set("Proxy-Authenticate", "Basic")
			w.WriteHeader(407)
			return
		}
		host := r.Host
		if r.Method != http.MethodConnect {
			host = r.URL.Host
		}
		if host != allow {
			w.Header().Set("Proxy-Authenticate", "Basic")
			w.WriteHeader(403)
			io.WriteString(w, "egress: "+host+" is not in the task's egress allow-list")
			return
		}
		if r.Method == http.MethodConnect {
			up, err := net.Dial("tcp", host)
			if err != nil {
				w.WriteHeader(502)
				return
			}
			hj, _ := w.(http.Hijacker)
			c, _, _ := hj.Hijack()
			c.Write([]byte("HTTP/1.1 200 Connection established\r\n\r\n"))
			go func() { io.Copy(up, c); up.Close() }()
			io.Copy(c, up)
			c.Close()
			return
		}
		res, err := http.DefaultTransport.RoundTrip(&http.Request{Method: r.Method, URL: r.URL, Header: http.Header{}, Host: r.URL.Host})
		if err != nil {
			w.WriteHeader(502)
			return
		}
		defer res.Body.Close()
		w.WriteHeader(res.StatusCode)
		io.Copy(w, res.Body)
	}))
	t.Cleanup(s.Close)
	return s, &seen
}

func TestProxyFetch(t *testing.T) {
	tlsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "token x" {
			w.WriteHeader(401)
			return
		}
		w.Header().Set("Location", "https://elsewhere/")
		w.WriteHeader(302) // never followed
	}))
	defer tlsSrv.Close()
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "plain ok") }))
	defer plain.Close()
	host := strings.TrimPrefix(tlsSrv.URL, "https://")
	p, seen := fakeProxy(t, host)
	route := ProxyRoute{URL: p.URL, User: "poller-p", Token: "tok-123456"}
	tr := ProxyTransport(route, tlsSrv.Client().Transport.(*http.Transport).TLSClientConfig)
	f := doer(client(tr), 0)
	r, err := f(context.Background(), Request{Method: "GET", URL: tlsSrv.URL + "/x", Headers: map[string]string{"Authorization": "token x"}})
	if err != nil || r.Status != 302 {
		t.Fatalf("https through the proxy: %v %+v", err, r)
	}
	if (*seen)[0] != "CONNECT "+host {
		t.Fatalf("the proxy saw %v", *seen)
	}
	// plain http: an absolute URI; a host not on the allow-list is the proxy's refusal, with its reason
	_, err = ProxyFetch(route)(context.Background(), Request{Method: "GET", URL: plain.URL + "/y"})
	want := "the egress proxy refused " + strings.TrimPrefix(plain.URL, "http://") + ": HTTP 403 egress: "
	if err == nil || !strings.HasPrefix(err.Error(), want) {
		t.Fatalf("http refusal: %v", err)
	}
	// https to a host not allowed: the CONNECT is refused
	other := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer other.Close()
	_, err = f(context.Background(), Request{Method: "GET", URL: other.URL})
	if err == nil || !strings.Contains(err.Error(), "the egress proxy refused "+strings.TrimPrefix(other.URL, "https://")+": HTTP 403") {
		t.Fatalf("CONNECT refusal: %v", err)
	}
	// a wrong sign-in
	bad := ProxyFetch(ProxyRoute{URL: p.URL, User: "poller-p", Token: "wrong"})
	if _, err := bad(context.Background(), Request{Method: "GET", URL: tlsSrv.URL}); err == nil || !strings.Contains(err.Error(), "HTTP 407") {
		t.Fatalf("407: %v", err)
	}
	if _, err := bad(context.Background(), Request{Method: "GET", URL: "ftp://x/"}); err == nil || err.Error() != "only http and https go through the egress proxy, not ftp:" {
		t.Fatalf("ftp: %v", err)
	}
	_ = tls.VersionTLS12
}

func TestV8JSONError(t *testing.T) {
	for in, want := range map[string]string{
		"":       "Unexpected end of JSON input",
		"<html>": `Unexpected token '<', "<html>" is not valid JSON`,
		"<!DOCTYPE html><html><body>x</body></html>": `Unexpected token '<', "<!DOCTYPE "... is not valid JSON`,
		`{"a":`: "Unexpected end of JSON input",
	} {
		if got := v8JSONError(in); got != want {
			t.Errorf("%q: %q, want %q", in, got, want)
		}
	}
}

func TestRedactor(t *testing.T) {
	r := NewRedactor()
	r.Add(SecretParts(`{"url":"https://git.example.com","token":"gtk_0123456789abcdef"}`)...)
	got := r.Redact("refused gtk_0123456789abcdef; Authorization: Bearer abcdefghijklmnopqrstuv; https://u:secretpw@h/")
	want := "refused [REDACTED]; Authorization: Bearer [REDACTED:bearer]; https://u:[REDACTED:url-password]@h/"
	if got != want {
		t.Fatalf("%q", got)
	}
}
