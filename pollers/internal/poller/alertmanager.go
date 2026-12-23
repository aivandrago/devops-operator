package poller

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// Alertmanager API v2 (alertmanager.ts fetchAlerts + parseAlerts): GET the active alerts that are not silenced or
// inhibited. Only GET; the credential goes only to this address, never with a redirect.

// AlertmanagerAuth is the address and sign-in of a source.
type AlertmanagerAuth struct {
	URL      string `json:"url"`
	User     string `json:"user,omitempty"`
	Password string `json:"password,omitempty"`
	Token    string `json:"token,omitempty"`
}

const maxAlerts = 5000
const maxAlertBytes = 16 * 1024 * 1024

var labelName = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,99}$`)
var fingerprintRe = regexp.MustCompile(`^[0-9a-zA-Z]+$`)

func amHeaders(a AlertmanagerAuth) map[string]string {
	h := map[string]string{"Accept": "application/json"}
	if a.Token != "" {
		h["Authorization"] = "Bearer " + a.Token
	} else if a.User != "" {
		h["Authorization"] = "Basic " + base64.StdEncoding.EncodeToString([]byte(a.User+":"+a.Password))
	}
	return h
}

func fetchAlerts(ctx context.Context, f Fetch, a AlertmanagerAuth) ([]J, error) {
	u := strings.TrimRight(a.URL, "/") + "/api/v2/alerts?active=true&silenced=false&inhibited=false"
	r, err := f(ctx, Request{Method: "GET", URL: u, Headers: amHeaders(a), Timeout: 15 * time.Second})
	if err != nil {
		var fe *FetchError
		if errors.As(err, &fe) {
			switch {
			case fe.Code != "":
				return nil, errors.New("Alertmanager does not answer (" + fe.Code + ")")
			case fe.Timeout:
				return nil, errors.New("Alertmanager does not answer in 15 s")
			}
		}
		return nil, errors.New("Alertmanager does not answer")
	}
	switch {
	case r.Status >= 300 && r.Status < 400:
		return nil, errors.New("Alertmanager answered with a redirect: check the address (core does not follow it with the credential)")
	case r.Status == 401 || r.Status == 403:
		return nil, errors.New("Alertmanager refused the credential (HTTP " + itoa(r.Status) + ")")
	case r.Status == 404:
		return nil, errors.New("no Alertmanager API v2 at this address (HTTP 404): check the address and its path")
	case !r.OK():
		return nil, errors.New("Alertmanager answered HTTP " + itoa(r.Status))
	}
	if jsLen(string(r.Body)) > maxAlertBytes {
		return nil, errors.New("the answer of Alertmanager is larger than 16 MB: narrow it with match and exclude")
	}
	if _, err := parseJSON(r.Body); err != nil {
		return nil, errors.New("the answer of Alertmanager is not JSON: check the address")
	}
	return parseAlerts(r.Body)
}

// stringsOf is strings(v, max, len): the first max entries of an object, string values only, names like labels.
func stringsOf(raw json.RawMessage, max, n int) J {
	out := J{}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return out
	}
	keys := jsKeys(objectKeys(raw))
	if len(keys) > max {
		keys = keys[:max]
	}
	for _, k := range keys {
		if s, ok := m[k].(string); ok && labelName.MatchString(k) {
			out[k] = jsSlice(s, n)
		}
	}
	return out
}

func exprOfGenerator(u string) string {
	if u == "" {
		return ""
	}
	p, err := url.Parse(u)
	if err != nil || p.Scheme == "" || (p.Host == "" && p.Opaque == "" && !strings.Contains(u, ":")) {
		return ""
	}
	q, err := url.ParseQuery(p.RawQuery)
	if err != nil {
		// URLSearchParams never fails: read what can be read
		q = url.Values{}
		for _, kv := range strings.Split(p.RawQuery, "&") {
			k, v, _ := strings.Cut(kv, "=")
			k1, e1 := url.QueryUnescape(k)
			v1, e2 := url.QueryUnescape(v)
			if e1 == nil && e2 == nil {
				q.Add(k1, v1)
			}
		}
	}
	if vs, ok := q["g0.expr"]; ok && len(vs) > 0 && vs[0] != "" {
		return jsSlice(vs[0], 2000)
	}
	return ""
}

func parseAlerts(body []byte) ([]J, error) {
	var list []json.RawMessage
	if json.Unmarshal(body, &list) != nil || list == nil {
		return nil, errors.New("the answer is not a list of alerts: is this the Alertmanager API v2?")
	}
	if len(list) > maxAlerts {
		list = list[:maxAlerts]
	}
	out := []J{}
	for _, raw := range list {
		var a map[string]json.RawMessage
		if json.Unmarshal(raw, &a) != nil || a == nil {
			continue
		}
		val := func(k string) any {
			var v any
			if r, ok := a[k]; ok {
				_ = json.Unmarshal(r, &v)
			}
			return v
		}
		fp := capStr(val("fingerprint"), 64)
		labels := stringsOf(a["labels"], 60, 300)
		if !fingerprintRe.MatchString(fp) || !truthy(labels["alertname"]) {
			continue
		}
		st := obj(val("status"))
		if state := capStr(st["state"], 20); state != "" && state != "active" {
			continue
		}
		al := J{"fingerprint": fp, "labels": labels, "annotations": stringsOf(a["annotations"], 30, 2000)}
		if s := capStr(val("startsAt"), 40); !math.IsNaN(dateParse(s)) {
			al["startsAt"] = s
		}
		if e := exprOfGenerator(capStr(val("generatorURL"), 4000)); e != "" {
			al["expr"] = e
		}
		out = append(out, al)
	}
	return out, nil
}
