package poller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Gitea issues as tickets (gitea-intake.ts), read only: the open issues with one of the intake's labels, and the
// comments on them.

// HTTPError is an answer of a service with a status (GiteaError, JiraError, LinearError).
type HTTPError struct {
	Msg    string
	Status int
	Code   string
}

func (e *HTTPError) Error() string { return e.Msg }

func statusOf(err error) (int, bool) {
	var h *HTTPError
	if errors.As(err, &h) {
		return h.Status, true
	}
	return 0, false
}

// Sleep waits; tests pass one that returns at once.
type Sleep func(ctx context.Context, ms float64)

func realSleep(ctx context.Context, ms float64) {
	t := time.NewTimer(time.Duration(ms * float64(time.Millisecond)))
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

// retryWait is the wait before the next try: Retry-After (seconds, at most 300), else 1 s doubled each try.
func retryWait(ra string, attempt int) float64 {
	ra = strings.TrimSpace(ra)
	if n, err := strconv.ParseFloat(ra, 64); err == nil && ra != "" && n > 0 && !math.IsInf(n, 0) {
		return math.Min(n, 300) * 1000
	}
	return 1000 * math.Pow(2, float64(attempt))
}

var giteaRepo = regexp.MustCompile(`^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`)
var dots = regexp.MustCompile(`^\.+$`)

const giteaMark = "devops-operator once="

type gitea struct {
	repo  string
	auth  string
	f     Fetch
	sleep Sleep
}

func newGitea(repo, auth string, f Fetch, sleep Sleep) (*gitea, error) {
	bad := !giteaRepo.MatchString(repo)
	for _, x := range strings.Split(repo, "/") {
		if dots.MatchString(x) {
			bad = true
		}
	}
	if bad {
		return nil, fmt.Errorf("a gitea repository is owner/name, not %s", repo)
	}
	return &gitea{repo: repo, auth: auth, f: f, sleep: sleep}, nil
}

func (g *gitea) at() string { return "/repos/" + g.repo }

func (g *gitea) request(ctx context.Context, method, path string) (any, error) {
	var login struct {
		URL   any `json:"url"`
		Token any `json:"token"`
	}
	if err := json.Unmarshal([]byte(g.auth), &login); err != nil {
		return nil, &HTTPError{Msg: "the gitea connection has no address and token"}
	}
	base, _ := login.URL.(string)
	tok, _ := login.Token.(string)
	if !truthy(login.URL) || !truthy(login.Token) {
		return nil, &HTTPError{Msg: "the gitea connection has no address and token"}
	}
	if base == "" || tok == "" { // a number or object: String() of it, as the TypeScript would send
		base, tok = jsString(login.URL), jsString(login.Token)
	}
	const max = 4
	split := strings.SplitN(path, "?", 2)[0]
	for attempt := 0; ; attempt++ {
		r, err := g.f(ctx, Request{Method: method, URL: strings.TrimSuffix(base, "/") + "/api/v1" + path, Headers: map[string]string{"Authorization": "token " + tok, "Accept": "application/json"}})
		if err != nil {
			return nil, err
		}
		if (r.Status == 429 || (r.Status >= 500 && method == "GET")) && attempt < max {
			g.sleep(ctx, retryWait(r.Get("retry-after"), attempt))
			continue
		}
		if r.Status >= 300 {
			msg := ""
			if j, err := parseJSON(r.Body); err == nil {
				if o := obj(j); o != nil {
					msg = strOr(o["message"], "")
				} else if j == nil {
					// JSON null: (null).message throws inside the try: no message
				}
			}
			var why string
			switch {
			case r.Status < 400:
				why = "a redirect: the repository was renamed, or the address is wrong"
			case r.Status == 401:
				why = "the token was refused"
			case r.Status == 403:
				why = "refused: the token needs write for issue, and its user access to the repository"
			default:
				why = jsSlice(msg, 300)
			}
			return nil, &HTTPError{Msg: strings.TrimSpace(fmt.Sprintf("Gitea %s %s: %d %s", method, split, r.Status, why)), Status: r.Status}
		}
		if len(r.Body) == 0 {
			return nil, nil
		}
		v, err := parseJSON(r.Body)
		if err != nil {
			return nil, &HTTPError{Msg: fmt.Sprintf("Gitea %s %s: the answer is not JSON", method, split), Status: r.Status}
		}
		return v, nil
	}
}

func (g *gitea) all(ctx context.Context, path string) ([]any, error) {
	const limit = 50
	var out []any
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	for page := 1; page <= 100; page++ {
		got, err := g.request(ctx, "GET", fmt.Sprintf("%s%slimit=%d&page=%d", path, sep, limit, page))
		if err != nil {
			return nil, err
		}
		list, ok := got.([]any)
		if got != nil && !ok {
			// out.push(...got) of an object: a TypeError in the TypeScript ("is not iterable")
			return nil, fmt.Errorf("Spread syntax requires ...iterable[Symbol.iterator] to be a function")
		}
		out = append(out, list...)
		if len(list) < limit {
			break
		}
	}
	return out, nil
}

func (g *gitea) key(n any) string { return g.repo + "#" + jsString(n) }

func (g *gitea) search(ctx context.Context, labels []string) ([]J, error) {
	if len(labels) == 0 {
		return nil, errors.New("a gitea intake needs labels: it never takes every issue")
	}
	q := searchParams("type", "issues", "state", "open", "labels", strings.Join(labels, ","))
	want := map[string]bool{}
	for _, l := range labels {
		want[strings.ToLower(l)] = true
	}
	list, err := g.all(ctx, g.at()+"/issues?"+q)
	if err != nil {
		return nil, err
	}
	out := []J{}
	for _, x := range list {
		i := obj(x)
		if i == nil {
			if x == nil {
				return nil, propErr("pull_request")
			}
			continue
		}
		if truthy(i["pull_request"]) {
			continue
		}
		has := false
		for _, l := range arr(i["labels"]) {
			if want[strings.ToLower(strOr(obj(l)["name"], "undefined"))] {
				has = true
				break
			}
		}
		if !has {
			continue
		}
		t := J{"key": g.key(i["number"]), "title": strOr(i["title"], "")}
		if truthy(i["body"]) {
			t["body"] = jsString(i["body"])
		}
		if u := obj(i["user"]); u != nil && truthy(u["login"]) {
			t["requester"] = jsString(u["login"])
		}
		out = append(out, t)
	}
	return out, nil
}

var issueNum = regexp.MustCompile(`^\d{1,18}$`)
var issueURL = regexp.MustCompile(`/issues/(\d+)$`)

func (g *gitea) number(key string) string {
	i := strings.LastIndex(key, "#")
	if i > 0 && strings.EqualFold(key[:i], g.repo) && issueNum.MatchString(key[i+1:]) {
		return key[i+1:]
	}
	return ""
}

type comment struct {
	key, id, author, text string
	at                    float64
	edited                float64 // NaN: not edited
	// editedNull: edited was set to a date that does not parse (JSON null), Linear only
	editedNull bool
}

func (c comment) json() J {
	m := J{"key": c.key, "id": c.id, "author": c.author, "text": c.text, "at": jsonNum(c.at)}
	if !math.IsNaN(c.edited) || c.editedNull {
		m["edited"] = jsonNum(c.edited)
	}
	return m
}

// jsonNum is a number as JSON.stringify writes it: NaN is null.
func jsonNum(f float64) any {
	if math.IsNaN(f) || math.IsInf(f, 0) {
		return nil
	}
	return f
}

func sortComments(cs []comment) {
	sort.SliceStable(cs, func(i, j int) bool { return cs[i].at-cs[j].at < 0 })
}

func (g *gitea) commentsSince(ctx context.Context, keys []string, sinceMs float64) ([]comment, error) {
	type nk struct{ n, key string }
	var order []nk
	idx := map[string]int{}
	for _, k := range keys {
		if n := g.number(k); n != "" {
			if i, ok := idx[n]; ok {
				order[i].key = k
			} else {
				idx[n] = len(order)
				order = append(order, nk{n, k})
			}
		}
	}
	if len(order) == 0 {
		return []comment{}, nil
	}
	type raw struct {
		key string
		c   J
	}
	var rs []raw
	if sinceMs > 0 {
		since := isoString(sinceMs)
		list, err := g.all(ctx, g.at()+"/issues/comments?since="+encodeURIComponent(since))
		if err != nil {
			return nil, err
		}
		for _, x := range list {
			c := obj(x)
			m := issueURL.FindStringSubmatch(strOr(c["issue_url"], ""))
			if m == nil {
				continue
			}
			if i, ok := idx[m[1]]; ok {
				rs = append(rs, raw{order[i].key, c})
			}
		}
	} else {
		for _, x := range order {
			got, err := g.request(ctx, "GET", fmt.Sprintf("%s/issues/%s/comments", g.at(), x.n))
			if err != nil {
				if s, ok := statusOf(err); ok && s == 404 {
					continue
				}
				return nil, err
			}
			for _, c := range arr(got) {
				rs = append(rs, raw{x.key, obj(c)})
			}
		}
	}
	out := []comment{}
	for _, r := range rs {
		c := r.c
		body := strOr(c["body"], "")
		at := dateParse(strOr(c["created_at"], "undefined"))
		upd := c["updated_at"]
		if upd == nil {
			upd = c["created_at"]
		}
		last := dateParse(strOr(upd, "undefined"))
		if strings.Contains(body, "<!-- "+giteaMark) || last < sinceMs {
			continue
		}
		author := "someone"
		if u := obj(c["user"]); u != nil && u["login"] != nil {
			author = jsString(u["login"])
		}
		cm := comment{key: r.key, id: strOr(c["id"], "undefined"), author: author, text: strings.TrimSpace(body), at: at, edited: math.NaN()}
		if last > at {
			cm.edited = last
		}
		out = append(out, cm)
	}
	sortComments(out)
	return out, nil
}
