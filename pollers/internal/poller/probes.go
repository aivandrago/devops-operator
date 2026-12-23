package poller

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
)

// The looks of the waits a checks pod does for core (watches.ts PROBES): github-checks, jira-status, http and dns.
// until and answer ask no service: core always looks at them itself and never hands them to a pod.

// SignIn is the address of a service and the headers that sign in to it (only ever sent under that address).
type SignIn struct {
	Base    string            `json:"base"`
	Headers map[string]string `json:"headers"`
}

type probeResult struct {
	state, summary string
	detail         any
}

// Resolve answers a DNS question (name, A|AAAA|CNAME|TXT).
type Resolve func(ctx context.Context, name, rrtype string) ([]string, error)

type probeDeps struct {
	fetch     func(ctx context.Context, service, url string, method string) (*Response, error)
	resolve   Resolve
	githubAPI string
	jiraBase  string
	hasGithub bool
	hasJira   bool
	now       func() float64
}

var probeService = map[string]string{"github-checks": "github", "jira-status": "jira"}

var remoteProbes = map[string]func(ctx context.Context, spec J, d probeDeps) (probeResult, error){
	"github-checks": githubChecks,
	"jira-status":   jiraStatus,
	"http":          httpStatus,
	"dns":           dnsRecord,
	// until and answer: local to core, never handed to a pod; one that got one anyway answers as core would
	"until": untilTime,
	"answer": func(context.Context, J, probeDeps) (probeResult, error) {
		return probeResult{state: "pending", summary: "no answer yet"}, nil
	},
}

func untilTime(_ context.Context, s J, d probeDeps) (probeResult, error) {
	at := jsString(s["at"])
	if d.now() >= dateParse(at) {
		return probeResult{state: "ok", summary: "it is " + at}, nil
	}
	return probeResult{state: "pending", summary: "waiting until " + at}, nil
}

// origin is new URL(u).origin.
func origin(u string) string {
	p, err := url.Parse(u)
	if err != nil || p.Scheme == "" || p.Host == "" {
		return ""
	}
	host := strings.ToLower(p.Hostname())
	port := p.Port()
	if (p.Scheme == "https" && port == "443") || (p.Scheme == "http" && port == "80") {
		port = ""
	}
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port != "" {
		host += ":" + port
	}
	return strings.ToLower(p.Scheme) + "://" + host
}

func signedDeps(signIn map[string]*SignIn, f Fetch, resolve Resolve) probeDeps {
	d := probeDeps{resolve: resolve}
	if s := signIn["github"]; s != nil {
		d.githubAPI, d.hasGithub = strings.TrimRight(s.Base, "/"), true
	}
	if s := signIn["jira"]; s != nil {
		d.jiraBase, d.hasJira = strings.TrimRight(s.Base, "/"), true
	}
	d.fetch = func(ctx context.Context, service, u, method string) (*Response, error) {
		h := map[string]string{}
		var s *SignIn
		if service != "http" {
			s = signIn[service]
		}
		if s != nil && origin(u) == origin(s.Base) && origin(u) != "" {
			for k, v := range s.Headers {
				h[k] = v
			}
		}
		return f(ctx, Request{Method: method, URL: u, Headers: h})
	}
	return d
}

func probeJSON(r *Response, what string) (any, error) {
	if !r.OK() {
		return nil, fmt.Errorf("%s: HTTP %d", what, r.Status)
	}
	return parseJSON(r.Body)
}

var red = map[string]bool{"failure": true, "cancelled": true, "timed_out": true, "action_required": true, "startup_failure": true}

func githubChecks(ctx context.Context, s J, d probeDeps) (probeResult, error) {
	api := "https://api.github.com"
	if d.hasGithub {
		api = d.githubAPI
	}
	repo := jsString(s["repo"])
	sha := s["sha"]
	if s["pr"] != nil && truthy(s["pr"]) {
		r, err := d.fetch(ctx, "github", fmt.Sprintf("%s/repos/%s/pulls/%s", api, repo, jsString(s["pr"])), "GET")
		if err != nil {
			return probeResult{}, err
		}
		pr, err := probeJSON(r, "pull request")
		if err != nil {
			return probeResult{}, err
		}
		head := obj(pr)["head"]
		if head == nil {
			return probeResult{}, propErr("sha")
		}
		sha = obj(head)["sha"]
	}
	r, err := d.fetch(ctx, "github", fmt.Sprintf("%s/repos/%s/commits/%s/check-runs?per_page=100", api, repo, jsString(sha)), "GET")
	if err != nil {
		return probeResult{}, err
	}
	cr, err := probeJSON(r, "check runs")
	if err != nil {
		return probeResult{}, err
	}
	if cr == nil {
		return probeResult{}, propErr("check_runs")
	}
	rv, ok := obj(cr)["check_runs"].([]any)
	if !ok {
		return probeResult{}, propErr("filter")
	}
	var reds []any
	open := 0
	for _, x := range rv {
		run := obj(x)
		status := run["status"]
		concl := ""
		if run["conclusion"] != nil {
			concl = jsString(run["conclusion"])
		}
		if status == "completed" && red[concl] {
			reds = append(reds, run["name"])
		}
		if status != "completed" {
			open++
		}
	}
	if len(reds) > 0 {
		names := make([]string, len(reds))
		for i, n := range reds {
			if n != nil {
				names[i] = jsString(n)
			}
		}
		det := J{"red": reds}
		if sha != nil {
			det["sha"] = sha
		}
		return probeResult{state: "failed", summary: "red CI: " + strings.Join(names, ", "), detail: det}, nil
	}
	if len(rv) == 0 || open > 0 {
		sum := "no checks yet"
		if len(rv) > 0 {
			sum = fmt.Sprintf("%d/%d checks finished", len(rv)-open, len(rv))
		}
		return probeResult{state: "pending", summary: sum}, nil
	}
	det := J{}
	if sha != nil {
		det["sha"] = sha
	}
	return probeResult{state: "ok", summary: fmt.Sprintf("CI green, %d/%d checks", len(rv), len(rv)), detail: det}, nil
}

func jiraStatus(ctx context.Context, s J, d probeDeps) (probeResult, error) {
	if !d.hasJira || d.jiraBase == "" {
		return probeResult{}, errors.New("no Jira site for this workspace")
	}
	key := jsString(s["key"])
	r, err := d.fetch(ctx, "jira", fmt.Sprintf("%s/rest/api/3/issue/%s?fields=status", d.jiraBase, key), "GET")
	if err != nil {
		return probeResult{}, err
	}
	v, err := probeJSON(r, "issue")
	if err != nil {
		return probeResult{}, err
	}
	fields := obj(v)["fields"]
	if fields == nil {
		return probeResult{}, propErr("status")
	}
	f := obj(obj(fields)["status"])
	if f == nil {
		return probeResult{}, propErr("name")
	}
	name := jsString(f["name"])
	want := jsString(s["status"])
	if strings.EqualFold(name, want) && strings.ToLower(name) == strings.ToLower(want) {
		return probeResult{state: "ok", summary: key + " is " + name}, nil
	}
	if c := obj(f["statusCategory"]); c != nil && c["key"] == "done" {
		return probeResult{state: "failed", summary: fmt.Sprintf("%s ended as %s, not %s", key, name, want)}, nil
	}
	return probeResult{state: "pending", summary: key + " is " + name}, nil
}

func httpStatus(ctx context.Context, s J, d probeDeps) (probeResult, error) {
	u := jsString(s["url"])
	code := "2xx"
	if s["code"] != nil {
		code = jsString(s["code"])
	}
	r, err := d.fetch(ctx, "http", u, "GET")
	if err != nil {
		return probeResult{state: "pending", summary: "no answer: " + err.Error()}, nil
	}
	hit := false
	if code == "2xx" {
		hit = r.Status >= 200 && r.Status < 300
	} else {
		hit = itoa(r.Status) == code
	}
	st := "pending"
	if hit {
		st = "ok"
	}
	return probeResult{state: st, summary: fmt.Sprintf("%s answered %d", u, r.Status)}, nil
}

// DefaultResolve asks the resolver of the host, as Node's dns.resolve does (no hosts file, no search list).
func DefaultResolve(ctx context.Context, name, rrtype string) ([]string, error) {
	var r net.Resolver
	switch strings.ToUpper(rrtype) {
	case "A", "AAAA":
		nw := "ip4"
		if strings.ToUpper(rrtype) == "AAAA" {
			nw = "ip6"
		}
		ips, err := r.LookupIP(ctx, nw, name)
		if err != nil {
			return nil, err
		}
		out := make([]string, len(ips))
		for i, ip := range ips {
			out[i] = ip.String()
		}
		return out, nil
	case "CNAME":
		c, err := r.LookupCNAME(ctx, name)
		if err != nil {
			return nil, err
		}
		if strings.EqualFold(strings.TrimSuffix(c, "."), strings.TrimSuffix(name, ".")) {
			return nil, errors.New("no CNAME")
		}
		return []string{strings.TrimSuffix(c, ".")}, nil
	case "TXT":
		return r.LookupTXT(ctx, name)
	}
	return nil, fmt.Errorf("unknown record type %s", rrtype)
}

func dnsRecord(ctx context.Context, s J, d probeDeps) (probeResult, error) {
	name, typ, value := jsString(s["name"]), jsString(s["type"]), jsString(s["value"])
	res := d.resolve
	if res == nil {
		res = DefaultResolve
	}
	got, err := res(ctx, name, typ)
	if err != nil {
		got = nil
	}
	norm := func(x string) string { return strings.TrimSuffix(strings.ToLower(x), ".") }
	for _, g := range got {
		if norm(g) == norm(value) {
			return probeResult{state: "ok", summary: fmt.Sprintf("%s resolves to %s", name, value)}, nil
		}
	}
	if len(got) > 0 {
		return probeResult{state: "pending", summary: fmt.Sprintf("%s resolves to %s", name, strings.Join(got, ", "))}, nil
	}
	return probeResult{state: "pending", summary: name + " does not resolve yet"}, nil
}
