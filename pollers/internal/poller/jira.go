package poller

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
)

// Jira Cloud REST v3 (jira.ts), read only: the intake's JQL, and the comments of its tickets.

var jiraSite = regexp.MustCompile(`^https://[^/]+$`)

type jira struct {
	site  string
	auth  string
	f     Fetch
	sleep Sleep
	now   func() float64
}

func newJira(site, auth string, f Fetch, sleep Sleep) (*jira, error) {
	if !jiraSite.MatchString(strings.TrimSuffix(site, "/")) {
		return nil, fmt.Errorf("Jira site must be https://host, not %s", site)
	}
	return &jira{site: site, auth: auth, f: f, sleep: sleep, now: func() float64 { return float64(time.Now().UnixMilli()) }}, nil
}

// adfText is Atlassian Document Format to plain text.
func adfText(node any) string {
	switch n := node.(type) {
	case nil:
		return ""
	case string:
		return n
	case map[string]any:
		t, _ := n["type"].(string)
		switch t {
		case "text":
			if s, ok := n["text"]; ok && s != nil {
				return jsString(s)
			}
			return ""
		case "hardBreak":
			return "\n"
		case "mention":
			if a := obj(n["attrs"]); a != nil && a["text"] != nil {
				return jsString(a["text"])
			}
			return ""
		}
		var b strings.Builder
		for _, c := range arr(n["content"]) {
			b.WriteString(adfText(c))
		}
		switch t {
		case "paragraph", "heading", "listItem", "codeBlock", "blockquote":
			return b.String() + "\n"
		}
		return b.String()
	}
	return ""
}

func jiraMessages(text []byte) string {
	var j struct {
		ErrorMessages []any          `json:"errorMessages"`
		Errors        map[string]any `json:"errors"`
	}
	if err := json.Unmarshal(text, &j); err != nil {
		return ""
	}
	var parts []string
	for _, m := range j.ErrorMessages {
		parts = append(parts, jsString(m))
	}
	for _, k := range jsKeys(objectKeys(rawField(text, "errors"))) {
		parts = append(parts, jsString(j.Errors[k]))
	}
	return jsSlice(strings.Join(parts, "; "), 300)
}

// rawField is the raw JSON of one field of an object.
func rawField(text []byte, name string) []byte {
	var m map[string]json.RawMessage
	if json.Unmarshal(text, &m) != nil {
		return nil
	}
	return m[name]
}

func (c *jira) request(ctx context.Context, method, path string, body any) (any, error) {
	auth := base64.StdEncoding.EncodeToString([]byte(c.auth))
	const max = 4
	var data []byte
	if body != nil {
		data, _ = stringify(body)
	}
	for attempt := 0; ; attempt++ {
		h := map[string]string{"Authorization": "Basic " + auth, "Accept": "application/json"}
		if body != nil {
			h["Content-Type"] = "application/json"
		}
		r, err := c.f(ctx, Request{Method: method, URL: strings.TrimSuffix(c.site, "/") + path, Headers: h, Body: data})
		if err != nil {
			return nil, err
		}
		read := method == "GET" || strings.HasPrefix(path, "/rest/api/3/search/")
		if (r.Status == 429 || (r.Status >= 500 && read)) && attempt < max {
			c.sleep(ctx, retryWait(r.Get("retry-after"), attempt))
			continue
		}
		if r.Status >= 400 {
			return nil, &HTTPError{Msg: fmt.Sprintf("Jira %s %s: %d %s", method, strings.SplitN(path, "?", 2)[0], r.Status, jiraMessages(r.Body)), Status: r.Status}
		}
		if len(r.Body) == 0 {
			return nil, nil
		}
		return parseJSON(r.Body)
	}
}

type jiraIssue struct {
	key, summary, description, reporter string
	hasReporter                         bool
}

func (c *jira) search(ctx context.Context, jql string) ([]jiraIssue, error) {
	var out []jiraIssue
	token := ""
	for {
		body := ordered{{"jql", jql}, {"maxResults", 50}, {"fields", []string{"summary", "description", "reporter", "status", "updated", "labels"}}}
		if token != "" {
			body = append(body, kv{"nextPageToken", token})
		}
		v, err := c.request(ctx, "POST", "/rest/api/3/search/jql", body)
		if err != nil {
			return nil, err
		}
		r := obj(v)
		if v == nil {
			return nil, propErr("issues")
		}
		issues, ok := r["issues"].([]any)
		if !ok {
			return nil, fmt.Errorf("r.issues is not iterable")
		}
		for _, x := range issues {
			i := obj(x)
			f := obj(i["fields"])
			if i == nil || f == nil {
				return nil, propErr("fields")
			}
			is := jiraIssue{key: strOr(i["key"], "undefined"), summary: strOr(f["summary"], ""), description: strings.TrimSpace(adfText(f["description"]))}
			if truthy(f["reporter"]) {
				rep := obj(f["reporter"])
				v := rep["accountId"]
				if v == nil {
					v = rep["displayName"]
				}
				if v != nil {
					is.reporter, is.hasReporter = jsString(v), truthy(v)
				}
			}
			out = append(out, is)
		}
		next := ""
		isLast, hasLast := r["isLast"]
		if (hasLast && isLast == false) || (!hasLast && truthy(r["nextPageToken"])) {
			if truthy(r["nextPageToken"]) {
				next = jsString(r["nextPageToken"])
			}
		}
		token = next
		if token == "" {
			break
		}
	}
	return out, nil
}

var jiraKey = regexp.MustCompile(`^[A-Z][A-Z0-9_]*-\d+$`)

func (c *jira) commentsSince(ctx context.Context, keys []string, sinceMs float64) ([]comment, error) {
	var ok []string
	for _, k := range keys {
		if jiraKey.MatchString(k) {
			ok = append(ok, k)
		}
	}
	out := []comment{}
	minutes := math.Max(1, math.Ceil((c.now()-sinceMs)/60_000)+1)
	for i := 0; i < len(ok); i += 100 {
		part := ok[i:min(i+100, len(ok))]
		changed := part
		if sinceMs > 0 {
			got, err := c.search(ctx, fmt.Sprintf("key in (%s) AND updated >= -%sm", strings.Join(part, ", "), jsNumber(minutes)))
			if err != nil {
				if s, isH := statusOf(err); !isH || s != 400 {
					return nil, err
				}
			} else {
				changed = nil
				for _, x := range got {
					changed = append(changed, x.key)
				}
			}
		}
		for _, key := range changed {
			v, err := c.request(ctx, "GET", "/rest/api/3/issue/"+key+"/comment?orderBy=-created&maxResults=50&expand=properties", nil)
			if err != nil {
				if s, isH := statusOf(err); isH && s == 404 {
					continue
				}
				return nil, err
			}
			if v == nil {
				return nil, propErr("comments")
			}
			for _, x := range arr(obj(v)["comments"]) {
				cm := obj(x)
				at := dateParse(strOr(cm["created"], "undefined"))
				u := cm["updated"]
				if u == nil {
					u = cm["created"]
				}
				last := dateParse(strOr(u, "undefined"))
				own := false
				for _, p := range arr(cm["properties"]) {
					if s, _ := obj(p)["key"].(string); s == "devops-operator" {
						own = true
					}
				}
				if own || last < sinceMs {
					continue
				}
				a := obj(cm["author"])
				author := "someone"
				if a != nil && a["displayName"] != nil {
					author = jsString(a["displayName"])
				} else if a != nil && a["accountId"] != nil {
					author = jsString(a["accountId"])
				}
				co := comment{key: key, id: strOr(cm["id"], "undefined"), author: author, text: strings.TrimSpace(adfText(cm["body"])), at: at, edited: math.NaN()}
				if last > at {
					co.edited = last
				}
				out = append(out, co)
			}
		}
	}
	sortComments(out)
	return out, nil
}
