package poller

import (
	"context"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
)

// Linear's GraphQL API (linear.ts), read only: the intake's issues and the comments on them.

const linearAPI = "https://api.linear.app/graphql"

type linear struct {
	auth  string
	f     Fetch
	sleep Sleep
}

type linearSelect struct {
	teams    []string
	labels   []string
	assignee string
}

func linearFilter(s linearSelect) (ordered, error) {
	if len(s.teams) == 0 && len(s.labels) == 0 && s.assignee == "" {
		return nil, errors.New("a linear intake needs teams, labels or assignee")
	}
	f := ordered{{"state", ordered{{"type", ordered{{"nin", []string{"completed", "canceled", "duplicate"}}}}}}}
	if len(s.teams) > 0 {
		f = append(f, kv{"team", ordered{{"key", ordered{{"in", s.teams}}}}})
	}
	if len(s.labels) > 0 {
		f = append(f, kv{"labels", ordered{{"some", ordered{{"name", ordered{{"in", s.labels}}}}}}})
	}
	if s.assignee != "" {
		if s.assignee == "me" {
			f = append(f, kv{"assignee", ordered{{"isMe", ordered{{"eq", true}}}}})
		} else {
			f = append(f, kv{"assignee", ordered{{"email", ordered{{"eq", s.assignee}}}}})
		}
	}
	return f, nil
}

// orNull is a cursor, or null before the first page (JSON.stringify writes null, never leaves it out).
func orNull(v any) any {
	if v == nil {
		return jsonNull
	}
	return v
}

func linearAuth(t string) string {
	if strings.HasPrefix(t, "lin_api_") {
		return t
	}
	return "Bearer " + t
}

func (c *linear) request(ctx context.Context, query string, vars ordered) (J, error) {
	auth := linearAuth(strings.TrimSpace(c.auth))
	read := strings.HasPrefix(strings.TrimLeft(query, " \t\r\n"), "query")
	const max = 4
	body, _ := stringify(ordered{{"query", query}, {"variables", vars}})
	for attempt := 0; ; attempt++ {
		r, err := c.f(ctx, Request{Method: "POST", URL: linearAPI, Headers: map[string]string{"Authorization": auth, "Content-Type": "application/json", "Accept": "application/json"}, Body: body})
		if err != nil {
			return nil, err
		}
		var j J
		if v, err := parseJSON(r.Body); err == nil {
			j = obj(v)
		}
		var e J
		if errs := arr(j["errors"]); len(errs) > 0 {
			e = obj(errs[0])
		}
		ext := obj(e["extensions"])
		code, _ := ext["code"].(string)
		throttled := r.Status == 429 || code == "RATELIMITED"
		if (throttled || (r.Status >= 500 && read)) && attempt < max {
			c.sleep(ctx, retryWait(r.Get("retry-after"), attempt))
			continue
		}
		data := obj(j["data"])
		if e != nil || len(arr(j["errors"])) > 0 || r.Status >= 400 || !truthy(j["data"]) {
			msg := ""
			if ext["userPresentableMessage"] != nil {
				msg = jsString(ext["userPresentableMessage"])
			} else if e["message"] != nil {
				msg = jsString(e["message"])
			}
			return nil, &HTTPError{Msg: strings.TrimSpace(fmt.Sprintf("Linear: %d %s", r.Status, jsSlice(msg, 300))), Status: r.Status, Code: code}
		}
		return data, nil
	}
}

const linearIntakeQuery = `query Intake($filter: IssueFilter, $first: Int, $after: String) {
          issues(filter: $filter, first: $first, after: $after) { nodes { identifier title description creator { email name } } pageInfo { hasNextPage endCursor } }
        }`

const linearSaidQuery = `query Said($filter: CommentFilter, $first: Int, $after: String) {
          comments(filter: $filter, first: $first, after: $after) { nodes { id body createdAt editedAt issue { identifier } user { name } externalUser { name } botActor { name } } pageInfo { hasNextPage endCursor } }
        }`

func (c *linear) search(ctx context.Context, s linearSelect) ([]J, error) {
	out := []J{}
	var after any
	for {
		filter, err := linearFilter(s)
		if err != nil {
			return nil, err
		}
		d, err := c.request(ctx, linearIntakeQuery, ordered{{"filter", filter}, {"first", 50}, {"after", orNull(after)}})
		if err != nil {
			return nil, err
		}
		is := obj(d["issues"])
		if is == nil {
			return nil, propErr("nodes")
		}
		for _, x := range arr(is["nodes"]) {
			i := obj(x)
			t := J{"key": i["identifier"], "title": i["title"]}
			if truthy(i["description"]) {
				t["body"] = i["description"]
			}
			cr := obj(i["creator"])
			by := cr["email"]
			if by == nil {
				by = cr["name"]
			}
			if truthy(by) {
				t["requester"] = by
			}
			out = append(out, t)
		}
		pi := obj(is["pageInfo"])
		after = nil
		if truthy(pi["hasNextPage"]) && pi["endCursor"] != nil {
			after = pi["endCursor"]
		}
		if !truthy(after) {
			break
		}
	}
	return out, nil
}

var linearKey = regexp.MustCompile(`^([A-Za-z0-9_]+)-(\d+)$`)

func (c *linear) commentsSince(ctx context.Context, keys []string, sinceMs float64) ([]comment, error) {
	var teams []string
	nums := map[string][]float64{}
	for _, k := range keys {
		if m := linearKey.FindStringSubmatch(k); m != nil {
			if _, ok := nums[m[1]]; !ok {
				teams = append(teams, m[1])
			}
			n, _ := strconv.ParseFloat(m[2], 64)
			nums[m[1]] = append(nums[m[1]], n)
		}
	}
	if len(teams) == 0 {
		return []comment{}, nil
	}
	var or []any
	for _, t := range teams {
		or = append(or, ordered{{"team", ordered{{"key", ordered{{"eq", t}}}}}, {"number", ordered{{"in", nums[t]}}}})
	}
	filter := ordered{{"updatedAt", ordered{{"gte", isoString(sinceMs)}}}, {"issue", ordered{{"or", or}}}}
	out := []comment{}
	var after any
	for {
		d, err := c.request(ctx, linearSaidQuery, ordered{{"filter", filter}, {"first", 100}, {"after", orNull(after)}})
		if err != nil {
			return nil, err
		}
		cs := obj(d["comments"])
		if cs == nil {
			return nil, propErr("nodes")
		}
		for _, x := range arr(cs["nodes"]) {
			n := obj(x)
			is := obj(n["issue"])
			if is == nil {
				continue
			}
			author := "someone"
			for _, k := range []string{"user", "externalUser", "botActor"} {
				if u := obj(n[k]); u != nil && u["name"] != nil {
					author = jsString(u["name"])
					break
				}
			}
			cm := comment{key: jsString(is["identifier"]), id: jsString(n["id"]), author: author, text: strings.TrimSpace(strOr(n["body"], "")), at: dateParse(strOr(n["createdAt"], "undefined")), edited: math.NaN()}
			if truthy(n["editedAt"]) {
				cm.edited = dateParse(jsString(n["editedAt"]))
				if math.IsNaN(cm.edited) {
					cm.editedNull = true
				}
			}
			out = append(out, cm)
		}
		pi := obj(cs["pageInfo"])
		after = nil
		if truthy(pi["hasNextPage"]) && pi["endCursor"] != nil {
			after = pi["endCursor"]
		}
		if !truthy(after) {
			break
		}
	}
	sortComments(out)
	return out, nil
}
