package poller

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strings"
	"time"
)

// The pollers of core in a pod of their own (poller-runner.ts, SPEC §11.1.1). No database: a heartbeat to core gets
// the assignment, the services it names are read, and what was read is pushed back to core over the internal API.
// Core decides everything. Secrets come in the assignment only, are kept in memory only and never written or logged.

// Groups a pod can run.
var Groups = []string{"intakes", "sources", "checks"}

// RemoteIntake is one intake as a pod gets it.
type RemoteIntake struct {
	ID       string         `json:"id"`
	Source   string         `json:"source"`
	Intake   string         `json:"intake"`
	Spec     map[string]any `json:"spec"`
	Auth     string         `json:"auth"`
	EveryMs  float64        `json:"everyMs"`
	Comments *CommentPlan   `json:"comments,omitempty"`
}

// CommentPlan: which tickets to read comments of now, from when (core keeps the cursor).
type CommentPlan struct {
	FirstLook []string `json:"firstLook"`
	Known     []string `json:"known"`
	Since     float64  `json:"since"`
	At        float64  `json:"at"`
}

// RemoteSource is one source as a pod gets it.
type RemoteSource struct {
	ID           string            `json:"id"`
	Source       string            `json:"source"`
	EveryMs      float64           `json:"everyMs"`
	Mark         *string           `json:"mark,omitempty"`
	Kube         *KubeSource       `json:"kube,omitempty"`
	Alertmanager *AlertmanagerAuth `json:"alertmanager,omitempty"`
}

// RemoteCheck is one wait to look at once now.
type RemoteCheck struct {
	ID       string  `json:"id"`
	Watch    float64 `json:"watch"`
	Kind     string  `json:"kind"`
	Spec     any     `json:"spec"`
	Deadline float64 `json:"deadline"`
	SignIn   *SignIn `json:"signIn,omitempty"`
}

// Assignment is core's answer to a heartbeat. Now: the ids of its intakes and sources a person asked to run (Run now,
// SPEC §11.1.2); they are due in this round whatever their interval.
type Assignment struct {
	Pod         string         `json:"pod"`
	HeartbeatMs float64        `json:"heartbeatMs"`
	Missed      float64        `json:"missed"`
	Intakes     []RemoteIntake `json:"intakes"`
	Sources     []RemoteSource `json:"sources"`
	Checks      []RemoteCheck  `json:"checks"`
	Now         []string       `json:"now,omitempty"`
	Egress      *ProxyRoute    `json:"egress,omitempty"`
}

// Options of a Runner; the fetches and the clock are for tests.
type Options struct {
	Core    string
	Token   string
	Pod     string
	Groups  []string
	Only    []string
	Version string
	// CoreFetch talks to core; ServiceFetch to Jira, Linear, Gitea; AmFetch to Alertmanager; CheckFetch to what the
	// waits look at. Nil: straight to the service, or through the egress proxy when the assignment says so.
	CoreFetch, ServiceFetch, AmFetch, CheckFetch Fetch
	// Kube: the API with this pod's service account; KubeFor: the same through the egress proxy.
	Kube    KubeAPI
	KubeFor func(route ProxyRoute) KubeAPI
	Resolve Resolve
	Log     func(string)
	Now     func() float64
	Sleep   Sleep
	// Tries of one push before it is given up (with backoff); default 5.
	Tries int
	// TrackerSleep: the waits between the retries of a tracker (tests: none).
	TrackerSleep Sleep
	// HasNow: Now was given (a probe's clock is the runner's only then, as in the TypeScript).
	HasNow bool
}

// Refused is a refusal of core that a retry does not change (wrong token, no such source).
type Refused struct {
	Status int
	Msg    string
}

func (e *Refused) Error() string { return e.Msg }

// CycleResult is one round.
type CycleResult struct {
	Assignment *Assignment
	Ran        []string
	Pushed     int
	Errors     []string
}

type via struct {
	key   string
	fetch Fetch
	kube  KubeAPI
}

// Runner is one poller pod.
type Runner struct {
	o     Options
	next  map[string]float64
	order []string // the keys of next in insertion order (Map iteration in the TypeScript)
	marks map[string]string
	red   *Redactor
	run   string
	seq   int
	last  *Assignment
	via   *via
}

func NewRunner(o Options) *Runner {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	if o.Now == nil {
		o.Now = func() float64 { return float64(time.Now().UnixMilli()) }
	}
	if o.Sleep == nil {
		o.Sleep = realSleep
	}
	if o.TrackerSleep == nil {
		o.TrackerSleep = realSleep
	}
	return &Runner{o: o, next: map[string]float64{}, marks: map[string]string{}, red: NewRedactor(), run: hex.EncodeToString(b)}
}

func (p *Runner) now() float64 { return p.o.Now() }
func (p *Runner) log(s string) {
	if p.o.Log != nil {
		p.o.Log(p.red.Redact(s))
	}
}

func lastSeg(path string) string {
	i := strings.LastIndex(path, "/")
	return path[i+1:]
}

// call is one call to core's internal API; 5xx, 429 and network errors are retried with backoff, a refusal is not.
func (p *Runner) call(ctx context.Context, path string, body any, out any) error {
	f := p.o.CoreFetch
	if f == nil {
		f = DirectFetch()
	}
	tries := p.o.Tries
	if tries == 0 {
		tries = 5
	}
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	wait := 500.0
	for i := 1; ; i++ {
		status := 0
		text := ""
		r, err := f(ctx, Request{Method: "POST", URL: strings.TrimRight(p.o.Core, "/") + path, Headers: map[string]string{"Authorization": "Bearer " + p.o.Token, "Content-Type": "application/json"}, Body: data, Timeout: 30 * time.Second})
		if err != nil {
			text = err.Error()
		} else {
			status, text = r.Status, string(r.Body)
		}
		if status >= 200 && status < 300 {
			v, err := parseJSON([]byte(text))
			if err != nil {
				return err
			}
			if out != nil {
				b, _ := json.Marshal(v)
				return json.Unmarshal(b, out)
			}
			return nil
		}
		why := text
		if v, err := parseJSON([]byte(text)); err == nil {
			if o := obj(v); o != nil && o["error"] != nil {
				why = jsString(o["error"])
			}
		}
		why = jsSlice(why, 300)
		if status != 0 && status < 500 && status != 429 {
			return &Refused{Status: status, Msg: fmt.Sprintf("core refused %s: HTTP %d %s", lastSeg(path), status, why)}
		}
		if i >= tries || ctx.Err() != nil {
			st := ""
			if status != 0 {
				st = fmt.Sprintf("HTTP %d ", status)
			}
			return fmt.Errorf("core did not take %s after %d tries: %s%s", lastSeg(path), i, st, why)
		}
		p.o.Sleep(ctx, wait)
		wait = math.Min(wait*2, 15_000)
	}
}

var authScheme = regexp.MustCompile(`^\w+\s+`)

// Beat is a heartbeat: core's answer is the assignment, with the sign-in of exactly what this pod runs.
func (p *Runner) Beat(ctx context.Context) (*Assignment, error) {
	body := map[string]any{"pod": p.o.Pod, "groups": p.o.Groups}
	if len(p.o.Only) > 0 {
		body["only"] = p.o.Only
	}
	if p.o.Version != "" {
		body["version"] = p.o.Version
	}
	var a Assignment
	if err := p.call(ctx, "/api/internal/pollers/beat", body, &a); err != nil {
		return nil, err
	}
	for _, x := range a.Intakes {
		p.red.Add(SecretParts(x.Auth)...)
	}
	for _, x := range a.Sources {
		if x.Alertmanager != nil {
			for _, v := range []string{x.Alertmanager.Password, x.Alertmanager.Token} {
				if v != "" {
					p.red.Add(SecretParts(v)...)
				}
			}
		}
	}
	if a.Checks == nil {
		a.Checks = []RemoteCheck{}
	}
	for _, x := range a.Checks {
		if x.SignIn != nil {
			for _, k := range sortedHeaderKeys(x.SignIn.Headers) {
				v := x.SignIn.Headers[k]
				p.red.Add(SecretParts(v)...)
				p.red.Add(authScheme.ReplaceAllString(v, ""))
			}
		}
	}
	if a.Egress != nil {
		p.red.Add(a.Egress.Token)
	}
	p.route(a.Egress)
	ids := func(a *Assignment) string {
		var l []string
		for _, x := range a.Intakes {
			l = append(l, x.ID)
		}
		for _, x := range a.Sources {
			l = append(l, x.ID)
		}
		sort.Strings(l)
		return strings.Join(l, ",")
	}
	now := ids(&a)
	if p.last == nil || ids(p.last) != now {
		if now == "" {
			now = "nothing (core runs them, or nothing is on)"
		}
		p.log("assignment: " + now)
	}
	p.last = &a
	return &a, nil
}

func sortedHeaderKeys(h map[string]string) []string {
	ks := make([]string, 0, len(h))
	for k := range h {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return ks
}

// route is the proxy route of the assignment: built again only when its sign-in changes.
func (p *Runner) route(e *ProxyRoute) {
	if e == nil {
		p.via = nil
		return
	}
	key := e.URL + "\n" + e.User + "\n" + e.Token
	if p.via != nil && p.via.key == key {
		return
	}
	v := &via{key: key, fetch: ProxyFetch(*e)}
	if p.o.KubeFor != nil {
		v.kube = p.o.KubeFor(*e)
	}
	p.via = v
	p.log("egress: through core's proxy " + e.URL)
}

// push sends one result; the once key makes a retry harmless.
func (p *Runner) push(ctx context.Context, poller, kind string, data J, ms float64) error {
	p.seq++
	body := J{"pod": p.o.Pod, "once": fmt.Sprintf("%s-%d", p.run, p.seq), "poller": poller, "kind": kind, "ms": ms}
	for k, v := range data {
		body[k] = v
	}
	return p.call(ctx, "/api/internal/pollers/push", body, nil)
}

func (p *Runner) due(id string, everyMs float64, mark *string) bool {
	now := p.now()
	changed := mark != nil && p.marks[id] != *mark
	if _, had := p.marks[id]; mark != nil && !had {
		changed = true
	}
	if !changed && now < p.next[id] {
		return false
	}
	if _, ok := p.next[id]; !ok {
		p.order = append(p.order, id)
	}
	p.next[id] = now + everyMs
	if mark != nil {
		p.marks[id] = *mark
	}
	return true
}

// Cycle is one round: a heartbeat, then every assigned poller that is due, each result pushed to core.
func (p *Runner) Cycle(ctx context.Context) (*CycleResult, error) {
	a, err := p.Beat(ctx)
	if err != nil {
		return nil, err
	}
	res := &CycleResult{Assignment: a, Ran: []string{}, Errors: []string{}}
	// Run now (SPEC §11.1.2): what core says a person asked for is due in this round, whatever its interval
	for _, id := range a.Now {
		if _, ok := p.next[id]; ok {
			p.next[id] = 0
		}
	}
	for i := range a.Intakes {
		x := &a.Intakes[i]
		if p.due(x.ID, x.EveryMs, nil) {
			res.Ran = append(res.Ran, x.ID)
			if err := p.intake(ctx, x, res); err != nil {
				return nil, err
			}
		}
	}
	for i := range a.Sources {
		x := &a.Sources[i]
		if p.due(x.ID, x.EveryMs, x.Mark) {
			res.Ran = append(res.Ran, x.ID)
			p.source(ctx, x, res)
		}
	}
	// the waits core handed over are due now: one look each, core keeps the backoff
	for i := range a.Checks {
		x := &a.Checks[i]
		res.Ran = append(res.Ran, fmt.Sprintf("%s#%s", x.ID, jsNumber(x.Watch)))
		p.check(ctx, x, res)
	}
	// pollers no longer assigned are due at once when they come back
	ids := map[string]bool{}
	for _, x := range a.Intakes {
		ids[x.ID] = true
	}
	for _, x := range a.Sources {
		ids[x.ID] = true
	}
	kept := p.order[:0]
	for _, k := range p.order {
		if ids[k] {
			kept = append(kept, k)
		} else {
			delete(p.next, k)
			delete(p.marks, k)
		}
	}
	p.order = kept
	return res, nil
}

func (p *Runner) send(ctx context.Context, res *CycleResult, poller, kind string, data J, ms float64) {
	if err := p.push(ctx, poller, kind, data, ms); err != nil {
		m := p.red.Redact(err.Error())
		res.Errors = append(res.Errors, poller+": "+m)
		p.log(poller + ": " + m)
		return
	}
	res.Pushed++
}

func (p *Runner) serviceFetch() Fetch {
	if p.o.ServiceFetch != nil {
		return p.o.ServiceFetch
	}
	if p.via != nil {
		return p.via.fetch
	}
	return DirectFetch()
}

// a tracker as the pod reads it: poll and comments, nothing to write with
type tracker interface {
	poll(ctx context.Context) ([]J, error)
	comments(ctx context.Context, keys []string, since float64) ([]comment, error)
}

type giteaT struct {
	c      *gitea
	labels []string
}

func (t giteaT) poll(ctx context.Context) ([]J, error) { return t.c.search(ctx, t.labels) }
func (t giteaT) comments(ctx context.Context, k []string, s float64) ([]comment, error) {
	return t.c.commentsSince(ctx, k, s)
}

type jiraT struct {
	c   *jira
	jql string
}

func (t jiraT) poll(ctx context.Context) ([]J, error) {
	is, err := t.c.search(ctx, t.jql)
	if err != nil {
		return nil, err
	}
	out := make([]J, 0, len(is))
	for _, i := range is {
		m := J{"key": i.key, "title": i.summary}
		if i.description != "" {
			m["body"] = i.description
		}
		if i.hasReporter {
			m["requester"] = i.reporter
		}
		out = append(out, m)
	}
	return out, nil
}
func (t jiraT) comments(ctx context.Context, k []string, s float64) ([]comment, error) {
	return t.c.commentsSince(ctx, k, s)
}

type linearT struct {
	c   *linear
	sel linearSelect
}

func (t linearT) poll(ctx context.Context) ([]J, error) { return t.c.search(ctx, t.sel) }
func (t linearT) comments(ctx context.Context, k []string, s float64) ([]comment, error) {
	return t.c.commentsSince(ctx, k, s)
}

func strList(v any) []string {
	var out []string
	for _, x := range arr(v) {
		out = append(out, jsString(x))
	}
	return out
}

// intakeTracker is connection-service.ts intakeTracker, read only. Its errors end the round, as there.
func (p *Runner) intakeTracker(x *RemoteIntake) (tracker, error) {
	s := x.Spec
	f := p.serviceFetch()
	switch s["type"] {
	case "jira":
		c, err := newJira(strOr(s["site"], "undefined"), x.Auth, f, p.o.TrackerSleep)
		if err != nil {
			return nil, err
		}
		return jiraT{c, strOr(s["jql"], "undefined")}, nil
	case "gitea":
		c, err := newGitea(strOr(s["repository"], "undefined"), x.Auth, f, p.o.TrackerSleep)
		if err != nil {
			return nil, err
		}
		return giteaT{c, strList(s["labels"])}, nil
	case "linear":
		sel := linearSelect{teams: strList(s["teams"]), labels: strList(s["labels"])}
		if truthy(s["assignee"]) {
			sel.assignee = jsString(s["assignee"])
		}
		return linearT{&linear{auth: x.Auth, f: f, sleep: p.o.TrackerSleep}, sel}, nil
	}
	return nil, fmt.Errorf("an intake of type %s is not a ticket tracker", jsString(s["type"]))
}

func commentsJSON(cs []comment) []J {
	out := make([]J, len(cs))
	for i, c := range cs {
		out[i] = c.json()
	}
	return out
}

func (p *Runner) intake(ctx context.Context, x *RemoteIntake, res *CycleResult) error {
	t, err := p.intakeTracker(x)
	if err != nil {
		return err
	}
	t0 := p.now()
	tickets, err := t.poll(ctx)
	if err != nil {
		p.send(ctx, res, x.ID, "error", J{"error": p.red.Redact(err.Error())}, p.now()-t0)
	} else {
		if tickets == nil {
			tickets = []J{}
		}
		p.send(ctx, res, x.ID, "tickets", J{"tickets": tickets}, p.now()-t0)
	}
	plan := x.Comments
	if plan == nil {
		return nil
	}
	t0 = p.now()
	var all []comment
	err = nil
	if len(plan.FirstLook) > 0 {
		var got []comment
		got, err = t.comments(ctx, plan.FirstLook, 0)
		all = append(all, got...)
	}
	if err == nil && len(plan.Known) > 0 {
		var got []comment
		got, err = t.comments(ctx, plan.Known, plan.Since)
		all = append(all, got...)
	}
	if err != nil {
		p.send(ctx, res, x.ID, "error", J{"part": "comments", "error": p.red.Redact(err.Error())}, p.now()-t0)
		return nil
	}
	fl := plan.FirstLook
	if fl == nil {
		fl = []string{}
	}
	p.send(ctx, res, x.ID, "comments", J{"comments": commentsJSON(all), "plan": J{"firstLook": fl, "at": plan.At}}, p.now()-t0)
	return nil
}

func (p *Runner) source(ctx context.Context, x *RemoteSource, res *CycleResult) {
	t0 := p.now()
	fail := func(err error) {
		p.send(ctx, res, x.ID, "error", J{"error": p.red.Redact(err.Error())}, p.now()-t0)
	}
	switch {
	case x.Alertmanager != nil:
		f := p.o.AmFetch
		if f == nil {
			if p.via != nil {
				f = p.via.fetch
			} else {
				f = DirectFetch()
			}
		}
		alerts, err := fetchAlerts(ctx, f, *x.Alertmanager)
		if err != nil {
			fail(err)
			return
		}
		p.send(ctx, res, x.ID, "alerts", J{"alerts": alerts}, p.now()-t0)
	case x.Kube != nil:
		kube := p.o.Kube
		if p.via != nil {
			kube = p.via.kube
		}
		if kube == nil {
			fail(errors.New("this poller pod does not run in a Kubernetes cluster, or has no service account token"))
			return
		}
		lists, err := listOperator(ctx, kube, *x.Kube, "this poller pod")
		if err != nil {
			fail(err)
			return
		}
		p.send(ctx, res, x.ID, "lists", J{"lists": lists}, p.now()-t0)
	}
}

// check is one look at a wait, with the sign-in of its own service only; what it saw goes to core, which decides.
func (p *Runner) check(ctx context.Context, x *RemoteCheck, res *CycleResult) {
	t0 := p.now()
	probe, ok := remoteProbes[x.Kind]
	fail := func(err error) {
		p.send(ctx, res, x.ID, "error", J{"watch": x.Watch, "error": p.red.Redact(err.Error())}, p.now()-t0)
	}
	if !ok {
		fail(fmt.Errorf("this poller pod knows no wait of kind %s: run the same image as core", x.Kind))
		return
	}
	f := p.o.CheckFetch
	if f == nil {
		if p.via != nil {
			f = p.via.fetch
		} else {
			f = DirectFetch()
		}
	}
	signIn := map[string]*SignIn{}
	if svc := probeService[x.Kind]; svc != "" && x.SignIn != nil {
		signIn[svc] = x.SignIn
	}
	d := signedDeps(signIn, f, p.o.Resolve)
	d.now = func() float64 { return float64(time.Now().UnixMilli()) }
	if p.o.HasNow {
		d.now = p.o.Now
	}
	spec := obj(x.Spec)
	if spec == nil {
		spec = J{}
	}
	r, err := probe(ctx, spec, d)
	if err != nil {
		fail(err)
		return
	}
	data := J{"watch": x.Watch, "state": r.state, "summary": p.red.Redact(r.summary)}
	if r.detail != nil {
		data["detail"] = r.detail
	}
	p.send(ctx, res, x.ID, "probe", data, p.now()-t0)
}

// Serve runs until ctx ends: a round, then sleep until the next poller is due or the next heartbeat, whichever comes
// first. A core that does not answer is retried; a refused token ends the run (a restart does not fix it).
func (p *Runner) Serve(ctx context.Context) error {
	wait := 1000.0
	for ctx.Err() == nil {
		var pause float64
		r, err := p.Cycle(ctx)
		if err == nil {
			wait = 1000
			soonest := r.Assignment.HeartbeatMs
			now := p.now()
			for _, k := range p.order {
				soonest = math.Min(soonest, p.next[k]-now)
			}
			pause = math.Max(250, soonest)
		} else {
			var rf *Refused
			if errors.As(err, &rf) && (rf.Status == 401 || rf.Status == 403) {
				return err
			}
			p.log("core: " + err.Error())
			pause = wait
			wait = math.Min(wait*2, 30_000)
		}
		p.o.Sleep(ctx, pause)
	}
	return nil
}
