package agent

// The one way to the Kubernetes API server. The method of the request is the constant GET, the service account
// token is read only here, and every path passes Check first (hack/cluster-agent-nowrite.sh proves all three).

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

const (
	saDir        = "/var/run/secrets/kubernetes.io/serviceaccount"
	maxAnswer    = 8 << 20
	maxSent      = 1 << 20
	kubeDeadline = 20 * time.Second
)

// Kube reads the API server of the cluster the agent runs in, with its own service account.
type Kube struct {
	base   string
	dir    string
	client *http.Client
	scope  []string
}

// InCluster finds the API server from the environment of the pod.
func InCluster(scope []string) (*Kube, error) {
	host, port := os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT")
	if host == "" {
		return nil, errors.New("not in a Kubernetes pod (KUBERNETES_SERVICE_HOST is empty)")
	}
	if port == "" {
		port = "443"
	}
	return NewKube("https://"+net.JoinHostPort(host, port), saDir, scope)
}

// NewKube reads the API server at base with the token and CA of dir (tests use a folder of their own).
func NewKube(base, dir string, scope []string) (*Kube, error) {
	pool := x509.NewCertPool()
	if ca, err := os.ReadFile(dir + "/ca.crt"); err == nil {
		pool.AppendCertsFromPEM(ca)
	} else if !strings.HasPrefix(base, "http://") {
		return nil, fmt.Errorf("no CA of the API server: %w", err)
	}
	tr := &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}, Proxy: nil, MaxIdleConns: 4, IdleConnTimeout: 90 * time.Second}
	return &Kube{base: strings.TrimRight(base, "/"), dir: dir, scope: scope,
		client: &http.Client{Transport: tr, Timeout: kubeDeadline, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

// Scope is the namespaces this agent reads; empty: all.
func (k *Kube) Scope() []string { return k.scope }

// Answer is what the API server said, already redacted.
type Answer struct {
	Status    int    `json:"status"`
	Type      string `json:"type,omitempty"`
	Body      string `json:"body"`
	Truncated bool   `json:"truncated,omitempty"`
}

// Get checks the path against the allow-list, reads it and redacts the answer.
func (k *Kube) Get(ctx context.Context, path string) (Answer, error) {
	q, err := Check(path, k.scope)
	if err != nil {
		return Answer{}, err
	}
	status, ctype, body, err := k.get(ctx, q.Path)
	if err != nil {
		return Answer{}, err
	}
	a := Answer{Status: status, Type: ctype}
	if q.Log {
		a.Body = Text(string(body))
	} else if strings.Contains(ctype, "json") {
		b, _ := JSON(body, q.Resource.Plural == "configmaps")
		a.Body = string(b)
	} else {
		a.Body = Text(string(body))
	}
	if len(a.Body) > maxSent {
		if q.Log { // the end of a log says more than its beginning
			a.Body = a.Body[len(a.Body)-maxSent:]
		} else {
			a.Body = a.Body[:maxSent]
		}
		a.Truncated = true
	}
	return a, nil
}

// get is the only request to the API server: GET, a checked path, the pod's token read for each call.
func (k *Kube) get(ctx context.Context, checked string) (int, string, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, kubeDeadline)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "GET", k.base+checked, nil)
	if err != nil {
		return 0, "", nil, err
	}
	// the kubelet renews the token on disk, so it is read for each call
	tok, err := os.ReadFile(k.dir + "/token")
	if err != nil {
		return 0, "", nil, fmt.Errorf("no service account token: %w", err)
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	req.Header.Set("Accept", "application/json, */*")
	req.Header.Set("User-Agent", "dop-cluster-agent/"+Version)
	res, err := k.client.Do(req)
	if err != nil {
		return 0, "", nil, err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer))
	if err != nil {
		return 0, "", nil, err
	}
	return res.StatusCode, res.Header.Get("Content-Type"), body, nil
}
