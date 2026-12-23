package poller

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"
	"time"
)

// The Kubernetes API with this pod's own service account (k8s.ts inCluster), GET only.

const saDir = "/var/run/secrets/kubernetes.io/serviceaccount"

// KubeAPI is a GET on an API path; the body is parsed JSON (or the text, when the answer is not JSON).
type KubeAPI interface {
	Get(ctx context.Context, path string) (int, any, error)
}

type inCluster struct {
	base string
	dir  string
	f    Fetch
}

// InCluster is the API of the own cluster, or nil when this pod has no service account token (intakes and checks pods
// mount none). route: through the egress proxy.
func InCluster(route *ProxyRoute) KubeAPI {
	return inClusterAt(os.Getenv("KUBERNETES_SERVICE_HOST"), os.Getenv("KUBERNETES_SERVICE_PORT"), saDir, route)
}

func inClusterAt(host, port, dir string, route *ProxyRoute) KubeAPI {
	if host == "" {
		return nil
	}
	if _, err := os.Stat(dir + "/token"); err != nil {
		return nil
	}
	ca, err := os.ReadFile(dir + "/ca.crt")
	if err != nil {
		return nil
	}
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ca)
	conf := &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	if port == "" {
		port = "443"
	}
	var tr *http.Transport
	if route != nil {
		tr = ProxyTransport(*route, conf)
	} else {
		tr = baseTransport()
		tr.TLSClientConfig = conf
	}
	return &inCluster{base: "https://" + net.JoinHostPort(host, port), dir: dir, f: doer(client(tr), 20*time.Second)}
}

func (k *inCluster) Get(ctx context.Context, path string) (int, any, error) {
	// the kubelet renews the token on disk, so it is read for each call
	tok, err := os.ReadFile(k.dir + "/token")
	if err != nil {
		return 0, nil, err
	}
	r, err := k.f(ctx, Request{Method: "GET", URL: k.base + path, Headers: map[string]string{"Authorization": "Bearer " + strings.TrimSpace(string(tok)), "Accept": "application/json"}})
	if err != nil {
		var fe *FetchError
		if errors.As(err, &fe) && fe.Timeout {
			return 0, nil, errors.New("the Kubernetes API did not answer in 20 s")
		}
		if errors.As(err, &fe) && fe.Code != "" {
			return 0, nil, fmt.Errorf("connect %s %s", fe.Code, strings.TrimPrefix(k.base, "https://"))
		}
		return 0, nil, err
	}
	var body any = string(r.Body)
	if strings.Contains(r.Header.Get("Content-Type"), "json") {
		v, err := parseJSON(r.Body)
		if err != nil {
			body = nil
		} else {
			body = v
		}
	}
	return r.Status, body, nil
}

// KubeSource is what a poller lists for an operator source.
type KubeSource struct {
	Title    string   `json:"title"`
	Group    string   `json:"group"`
	Version  string   `json:"version"`
	Plurals  []string `json:"plurals"`
	Optional []string `json:"optional,omitempty"`
}

// listOperator lists every object of an operator's kinds (all pages); an optional kind this version lacks stays out.
func listOperator(ctx context.Context, kube KubeAPI, op KubeSource, who string) (J, error) {
	out := J{}
	has := func(l []string, s string) bool {
		for _, x := range l {
			if x == s {
				return true
			}
		}
		return false
	}
	for _, p := range op.Plurals {
		items := []any{}
		cont := ""
		absent := false
		for {
			path := fmt.Sprintf("/apis/%s/%s/%s?limit=500", op.Group, op.Version, p)
			if cont != "" {
				path += "&continue=" + encodeURIComponent(cont)
			}
			status, body, err := kube.Get(ctx, path)
			if err != nil {
				return nil, err
			}
			if (status == 404 || status == 403) && has(op.Optional, p) {
				absent = true
				break
			}
			if status == 404 {
				return nil, fmt.Errorf("%s is not installed in this cluster", op.Title)
			}
			if status == 403 {
				return nil, fmt.Errorf("%s may not read %s.%s: apply the output of \"dop operators access\"", who, p, op.Group)
			}
			if status != 200 {
				return nil, fmt.Errorf("the Kubernetes API answered %d for %s", status, p)
			}
			if body == nil {
				return nil, propErr("items")
			}
			b := obj(body)
			items = append(items, arr(b["items"])...)
			cont = ""
			if md := obj(b["metadata"]); md != nil && md["continue"] != nil {
				cont = jsString(md["continue"])
			}
			if cont == "" {
				break
			}
		}
		if !absent {
			out[p] = items
		}
	}
	return out, nil
}
