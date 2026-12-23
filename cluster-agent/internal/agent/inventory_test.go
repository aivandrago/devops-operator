package agent

import "testing"

func TestEnvLabel(t *testing.T) {
	cases := []struct {
		labels map[string]string
		want   string
	}{
		{map[string]string{"env": "Prod"}, "prod"},
		{map[string]string{"app.kubernetes.io/environment": "staging", "team": "x"}, "staging"},
		{map[string]string{"environment": " production "}, "production"},
		{map[string]string{"team": "x"}, ""},
		{nil, ""},
	}
	for _, c := range cases {
		if got := envLabel(c.labels); got != c.want {
			t.Errorf("envLabel(%v) = %q, want %q", c.labels, got, c.want)
		}
	}
}

func TestSameEnv(t *testing.T) {
	if got := sameEnv([]string{"prod", "prod"}); got != "prod" {
		t.Errorf("all alike: %q", got)
	}
	if got := sameEnv([]string{"prod", "staging"}); got != "" {
		t.Errorf("two differ: %q", got)
	}
	if got := sameEnv([]string{"prod", ""}); got != "" {
		t.Errorf("one without: %q", got)
	}
	if got := sameEnv(nil); got != "" {
		t.Errorf("none: %q", got)
	}
}
