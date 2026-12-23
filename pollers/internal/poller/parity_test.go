package poller

// Parity with the TypeScript pollers: the same fixtures as packages/core/test/poller-parity.test.ts, the same
// recorded pushes, calls, log lines and errors.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
)

type fxSvc struct {
	Method  string            `json:"method"`
	URL     string            `json:"url"`
	Status  int               `json:"status"`
	JSON    json.RawMessage   `json:"json"`
	Text    *string           `json:"text"`
	Match   string            `json:"match"`
	Headers map[string]string `json:"headers"`
	Times   *int              `json:"times"`
	Error   *struct {
		Code    string `json:"code"`
		Timeout bool   `json:"timeout"`
		Message string `json:"message"`
	} `json:"error"`
}

type fixture struct {
	Name        string              `json:"name"`
	Now         float64             `json:"now"`
	Step        float64             `json:"step"`
	Cycles      int                 `json:"cycles"`
	Groups      []string            `json:"groups"`
	Assignments []json.RawMessage   `json:"assignments"`
	Services    []fxSvc             `json:"services"`
	DNS         map[string][]string `json:"dns"`
	Kube        bool                `json:"kube"`
	Expected    json.RawMessage     `json:"expected"`
}

type fxRound struct {
	Pushes []J      `json:"pushes"`
	Errors []string `json:"errors"`
	Ran    []string `json:"ran"`
	Error  *string  `json:"error,omitempty"`
}

type fxExpected struct {
	Rounds []fxRound `json:"rounds"`
	Calls  []string  `json:"calls"`
	Log    []string  `json:"log"`
}

func authOf(h map[string]string) string {
	for k, v := range h {
		if strings.EqualFold(k, "authorization") {
			w := strings.Fields(v)
			if len(w) > 1 {
				return " auth=" + w[0]
			}
			return " auth=key"
		}
	}
	return ""
}

type fxServices struct {
	f     *fixture
	used  map[int]int
	calls *[]string
}

func (s *fxServices) answer(method, url string, headers map[string]string, body []byte) (*Response, error) {
	*s.calls = append(*s.calls, method+" "+url+authOf(headers))
	idx := -1
	for i, e := range s.f.Services {
		if e.Method == method && e.URL == url && (e.Match == "" || bytes.Contains(body, []byte(e.Match))) && (e.Times == nil || s.used[i] < *e.Times) {
			idx = i
			break
		}
	}
	if idx < 0 {
		return &Response{Status: 404, Header: http.Header{"Content-Type": {"application/json"}}, Body: []byte(`{"message":"no fixture"}`)}, nil
	}
	s.used[idx]++
	e := s.f.Services[idx]
	if e.Error != nil {
		switch {
		case e.Error.Timeout:
			return nil, &FetchError{Timeout: true}
		case e.Error.Message != "":
			return nil, errors.New(e.Error.Message)
		}
		return nil, &FetchError{Code: e.Error.Code}
	}
	h := http.Header{}
	var b []byte
	if e.Text != nil {
		b = []byte(*e.Text)
	} else if e.JSON != nil {
		b = e.JSON // as written: the order of the keys is part of what is read
	}
	if e.JSON != nil {
		h.Set("Content-Type", "application/json")
	}
	for k, v := range e.Headers {
		h.Set(k, v)
	}
	return &Response{Status: e.Status, Header: h, Body: b}, nil
}

func (s *fxServices) fetch(_ context.Context, r Request) (*Response, error) {
	return s.answer(strings.ToUpper(r.Method), r.URL, r.Headers, r.Body)
}

type fxKube struct{ s *fxServices }

func (k fxKube) Get(_ context.Context, path string) (int, any, error) {
	r, err := k.s.answer("GET", "kube:"+path, nil, nil)
	if err != nil {
		return 0, nil, err
	}
	if strings.Contains(r.Header.Get("Content-Type"), "json") {
		v, err := parseJSON(r.Body)
		if err != nil {
			return 0, nil, err
		}
		return r.Status, v, nil
	}
	return r.Status, string(r.Body), nil
}

var onceRe = regexp.MustCompile(`^[0-9a-f]{12}-\d+$`)

func runFixture(t *testing.T, f *fixture) fxExpected {
	calls := []string{}
	logs := []string{}
	s := &fxServices{f: f, used: map[int]int{}, calls: &calls}
	now := f.Now
	beat := 0
	var pushes []J
	core := func(_ context.Context, r Request) (*Response, error) {
		var body J
		_ = json.Unmarshal(r.Body, &body)
		if strings.HasSuffix(r.URL, "/api/internal/pollers/beat") {
			a := f.Assignments[min(beat, len(f.Assignments)-1)]
			beat++
			return &Response{Status: 200, Body: a}, nil
		}
		if !onceRe.MatchString(jsString(body["once"])) {
			t.Errorf("once key %v", body["once"])
		}
		delete(body, "once")
		delete(body, "ms")
		pushes = append(pushes, body)
		return &Response{Status: 200, Body: []byte(`{"ok":true}`)}, nil
	}
	o := Options{
		Core: "http://core.test:8771/w/hs", Token: strings.Repeat("t", 40), Pod: "dop-pollers-test-0", Groups: f.Groups,
		CoreFetch: core, ServiceFetch: s.fetch, AmFetch: s.fetch, CheckFetch: s.fetch,
		Resolve: func(_ context.Context, name, typ string) ([]string, error) {
			if v, ok := f.DNS[name+" "+typ]; ok {
				return v, nil
			}
			return nil, errors.New("queryA ENOTFOUND " + name)
		},
		Log: func(x string) { logs = append(logs, x) }, Now: func() float64 { return now }, HasNow: true,
		Sleep: func(context.Context, float64) {}, TrackerSleep: func(context.Context, float64) {},
	}
	if f.Kube {
		o.Kube = fxKube{s}
		o.KubeFor = func(ProxyRoute) KubeAPI { return fxKube{s} }
	}
	r := NewRunner(o)
	var rounds []fxRound
	for i := 0; i < f.Cycles; i++ {
		pushes = []J{}
		res, err := r.Cycle(context.Background())
		if err != nil {
			m := err.Error()
			rounds = append(rounds, fxRound{Pushes: pushes, Errors: []string{}, Ran: []string{}, Error: &m})
		} else {
			rounds = append(rounds, fxRound{Pushes: pushes, Errors: res.Errors, Ran: res.Ran})
		}
		now += f.Step
	}
	return fxExpected{Rounds: rounds, Calls: calls, Log: logs}
}

// normal is v through JSON, so both sides compare as plain JSON values.
func normal(t *testing.T, v any) any {
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func diff(t *testing.T, path string, got, want any) {
	if reflect.DeepEqual(got, want) {
		return
	}
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if ok {
			keys := map[string]bool{}
			for k := range w {
				keys[k] = true
			}
			for k := range g {
				keys[k] = true
			}
			ks := make([]string, 0, len(keys))
			for k := range keys {
				ks = append(ks, k)
			}
			sort.Strings(ks)
			for _, k := range ks {
				diff(t, path+"."+k, g[k], w[k])
			}
			return
		}
	case []any:
		g, ok := got.([]any)
		if ok && len(g) == len(w) {
			for i := range w {
				diff(t, path+"["+itoa(i)+"]", g[i], w[i])
			}
			return
		}
		if ok {
			gb, _ := json.Marshal(g)
			wb, _ := json.Marshal(w)
			t.Errorf("%s: %d items, want %d\n got: %.2000s\nwant: %.2000s", path, len(g), len(w), gb, wb)
			return
		}
	}
	gb, _ := json.Marshal(got)
	wb, _ := json.Marshal(want)
	t.Errorf("%s:\n got: %.1500s\nwant: %.1500s", path, gb, wb)
}

func TestParity(t *testing.T) {
	files, _ := filepath.Glob(filepath.Join("..", "..", "testdata", "parity", "*.json"))
	if len(files) < 5 {
		t.Fatalf("fixtures: %d", len(files))
	}
	for _, file := range files {
		t.Run(strings.TrimSuffix(filepath.Base(file), ".json"), func(t *testing.T) {
			b, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var f fixture
			if err := json.Unmarshal(b, &f); err != nil {
				t.Fatal(err)
			}
			if len(f.Expected) == 0 || string(f.Expected) == "null" {
				t.Fatalf("%s has no expected: run the TypeScript test with PARITY_REGEN=1", file)
			}
			var want any
			_ = json.Unmarshal(f.Expected, &want)
			diff(t, "expected", normal(t, runFixture(t, &f)), want)
		})
	}
}
