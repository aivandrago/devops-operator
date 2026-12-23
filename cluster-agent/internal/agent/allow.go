// Package agent is the DOP Cluster Agent: a read-only agent that connects out to dop and answers allow-listed
// read queries about the cluster it runs in (SPEC §5.10.16). It has no Kubernetes client library: one function
// sends GET requests to the API server, and every path is checked here first.
package agent

import (
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Resource is one kind the agent may read.
type Resource struct {
	Group      string // "" for the core group
	Version    string
	Plural     string
	Namespaced bool
}

// Resources is the allow-list. Secrets are not here and never will be; neither is any subresource but pods/log.
var Resources = []Resource{
	{"", "v1", "pods", true},
	{"", "v1", "nodes", false},
	{"", "v1", "namespaces", false},
	{"", "v1", "services", true},
	{"", "v1", "endpoints", true},
	{"", "v1", "events", true},
	{"", "v1", "configmaps", true},
	{"", "v1", "persistentvolumeclaims", true},
	{"", "v1", "persistentvolumes", false},
	{"", "v1", "replicationcontrollers", true},
	{"apps", "v1", "deployments", true},
	{"apps", "v1", "replicasets", true},
	{"apps", "v1", "statefulsets", true},
	{"apps", "v1", "daemonsets", true},
	{"batch", "v1", "jobs", true},
	{"batch", "v1", "cronjobs", true},
	{"networking.k8s.io", "v1", "ingresses", true},
	{"networking.k8s.io", "v1", "networkpolicies", true},
	{"autoscaling", "v2", "horizontalpodautoscalers", true},
	{"policy", "v1", "poddisruptionbudgets", true},
	{"metrics.k8s.io", "v1beta1", "pods", true},
	{"metrics.k8s.io", "v1beta1", "nodes", false},
	// the reports of FinOps Operator and Ward Operator (cluster-scoped; since 0.1.1)
	{"finops.hypersurgery.dev", "v1alpha1", "costreports", false},
	{"finops.hypersurgery.dev", "v1alpha1", "pricebooks", false},
	{"finops.hypersurgery.dev", "v1alpha1", "nodeinventories", false},
	{"ward.hypersurgery.dev", "v1alpha1", "securityreports", false},
	{"ward.hypersurgery.dev", "v1alpha1", "securityfindings", false},
}

// Caps of a log read.
const (
	MaxTailLines   = 500
	MaxLogBytes    = 256 << 10
	MaxSinceSecond = 86400
	MaxListLimit   = 500
)

var (
	dnsName   = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$`)
	nodeName  = regexp.MustCompile(`^[a-z0-9]([-a-z0-9.:]{0,251}[a-z0-9])?$`)
	selector  = regexp.MustCompile(`^[A-Za-z0-9._/=!,()\- ]{0,512}$`)
	continueT = regexp.MustCompile(`^[A-Za-z0-9_=\-]*$`)
)

// ErrRefused marks a query the allow-list does not let through.
var ErrRefused = errors.New("refused")

func refuse(format string, a ...any) error {
	return fmt.Errorf("%w: %s", ErrRefused, fmt.Sprintf(format, a...))
}

// Query is a checked read: which resource, where, and the clean path to send.
type Query struct {
	Resource  Resource
	Namespace string
	Name      string
	Log       bool
	Version   bool // GET /version
	Path      string
}

func find(group, version, plural string) (Resource, bool) {
	for _, r := range Resources {
		if r.Group == group && r.Version == version && r.Plural == plural {
			return r, true
		}
	}
	return Resource{}, false
}

// Check parses a Kubernetes API path with its query and lets it through only when every part is on the allow-list
// and inside the namespaces of the scope (empty scope: all namespaces). It returns the path to send, rebuilt from
// the checked parts, so nothing unchecked reaches the API server.
func Check(raw string, scope []string) (Query, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || u.Fragment != "" || u.Opaque != "" {
		return Query{}, refuse("not an API path")
	}
	if u.Path == "/version" && u.RawQuery == "" {
		return Query{Version: true, Path: "/version"}, nil
	}
	if strings.Contains(u.Path, "//") || strings.Contains(u.Path, "/../") || strings.HasSuffix(u.Path, "/..") || strings.HasSuffix(u.Path, "/") || u.RawPath != "" {
		return Query{}, refuse("a path with empty, dot or escaped parts")
	}
	seg := strings.Split(strings.TrimPrefix(u.Path, "/"), "/")
	var group, version string
	switch {
	case len(seg) >= 3 && seg[0] == "api" && seg[1] == "v1":
		version, seg = "v1", seg[2:]
	case len(seg) >= 4 && seg[0] == "apis":
		group, version, seg = seg[1], seg[2], seg[3:]
	default:
		return Query{}, refuse("only paths under /api/v1 and /apis/<group>/<version>")
	}
	q := Query{}
	if len(seg) >= 3 && seg[0] == "namespaces" {
		q.Namespace, seg = seg[1], seg[2:]
		if !dnsName.MatchString(q.Namespace) {
			return Query{}, refuse("a namespace name")
		}
	}
	plural := seg[0]
	if plural == "secrets" || plural == "serviceaccounts" {
		return Query{}, refuse("%s are never read by this agent", plural)
	}
	r, ok := find(group, version, plural)
	if !ok {
		g := group
		if g == "" {
			g = "core"
		}
		return Query{}, refuse("%s (%s/%s) is not on the agent's list of readable kinds", plural, g, version)
	}
	q.Resource = r
	if q.Namespace != "" && !r.Namespaced {
		return Query{}, refuse("%s have no namespace", plural)
	}
	switch len(seg) {
	case 1:
	case 2:
		q.Name = seg[1]
	case 3:
		q.Name = seg[1]
		if seg[2] != "log" || r.Plural != "pods" || r.Group != "" {
			return Query{}, refuse("the only subresource read is pods/log, not %s/%s", plural, seg[2])
		}
		q.Log = true
	default:
		return Query{}, refuse("a path with too many parts")
	}
	if q.Name != "" {
		re := dnsName
		if r.Plural == "nodes" {
			re = nodeName
		}
		if !re.MatchString(q.Name) {
			return Query{}, refuse("an object name")
		}
		if r.Namespaced && q.Namespace == "" {
			return Query{}, refuse("a %s needs its namespace", strings.TrimSuffix(plural, "s"))
		}
	}
	if len(scope) > 0 && r.Namespaced {
		if q.Namespace == "" {
			return Query{}, refuse("this agent reads only the namespaces %s: name one", strings.Join(scope, ", "))
		}
		if !slices.Contains(scope, q.Namespace) {
			return Query{}, refuse("namespace %s is outside this agent's scope (%s)", q.Namespace, strings.Join(scope, ", "))
		}
	}
	if len(scope) > 0 && r.Plural == "namespaces" && q.Name != "" && !slices.Contains(scope, q.Name) {
		return Query{}, refuse("namespace %s is outside this agent's scope", q.Name)
	}
	vals, err := url.ParseQuery(u.RawQuery)
	if err != nil {
		return Query{}, refuse("a broken query string")
	}
	out := url.Values{}
	for k, v := range vals {
		if len(v) != 1 {
			return Query{}, refuse("parameter %s given more than once", k)
		}
		x := v[0]
		bad := func() error { return refuse("parameter %s=%q", k, x) }
		num := func(max int) error {
			n, err := strconv.Atoi(x)
			if err != nil || n < 1 || n > max {
				return refuse("parameter %s is a number from 1 to %d", k, max)
			}
			return nil
		}
		if q.Log {
			switch k {
			case "container":
				if !dnsName.MatchString(x) {
					return Query{}, bad()
				}
			case "tailLines":
				if err := num(MaxTailLines); err != nil {
					return Query{}, err
				}
			case "limitBytes":
				if err := num(MaxLogBytes); err != nil {
					return Query{}, err
				}
			case "sinceSeconds":
				if err := num(MaxSinceSecond); err != nil {
					return Query{}, err
				}
			case "previous", "timestamps":
				if x != "true" && x != "false" {
					return Query{}, bad()
				}
			default:
				return Query{}, refuse("parameter %s is not allowed on a log read", k)
			}
		} else {
			switch k {
			case "limit":
				if err := num(MaxListLimit); err != nil {
					return Query{}, err
				}
			case "labelSelector", "fieldSelector":
				if !selector.MatchString(x) || q.Name != "" {
					return Query{}, bad()
				}
			case "continue":
				if len(x) > 4096 || !continueT.MatchString(x) || q.Name != "" {
					return Query{}, bad()
				}
			case "watch", "follow":
				return Query{}, refuse("%s is not allowed: the agent reads, it does not stream", k)
			default:
				return Query{}, refuse("parameter %s is not allowed", k)
			}
		}
		out.Set(k, x)
	}
	if q.Log {
		// a log read is always capped, whatever was asked
		if out.Get("tailLines") == "" {
			out.Set("tailLines", "100")
		}
		if out.Get("limitBytes") == "" {
			out.Set("limitBytes", strconv.Itoa(MaxLogBytes))
		}
	} else if q.Name == "" && out.Get("limit") == "" {
		out.Set("limit", strconv.Itoa(MaxListLimit))
	}
	p := "/api/" + r.Version
	if r.Group != "" {
		p = "/apis/" + r.Group + "/" + r.Version
	}
	if q.Namespace != "" {
		p += "/namespaces/" + q.Namespace
	}
	p += "/" + r.Plural
	if q.Name != "" {
		p += "/" + q.Name
	}
	if q.Log {
		p += "/log"
	}
	if len(out) > 0 {
		p += "?" + out.Encode()
	}
	q.Path = p
	return q, nil
}
