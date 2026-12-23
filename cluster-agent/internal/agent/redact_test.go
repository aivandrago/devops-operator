package agent

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestObjectRedaction(t *testing.T) {
	pod := `{"kind":"Pod","metadata":{"name":"web","managedFields":[{"x":1}],"annotations":{
	  "kubectl.kubernetes.io/last-applied-configuration":"{\"spec\":{}}","vault.example/token":"s.abcdef123456","note":"plain","x/url":"postgres://app:hunter2secret@db:5432/app"}},
	  "spec":{"containers":[{"name":"app","image":"web:1","args":["--token=abc123456789","--password","hunter2hunter2","--port=80","-v"],
	  "command":["/bin/app","--api-key","sk\u002dant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
	  "env":[{"name":"DB_PASSWORD","value":"hunter2hunter2"},{"name":"FROM","valueFrom":{"secretKeyRef":{"name":"db","key":"password"}}},{"name":"PLAIN","value":"x"}]}]}}`
	var v any
	if err := json.Unmarshal([]byte(pod), &v); err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(Object(v, false))
	s := string(b)
	for _, leak := range []string{"hunter2", "abc123456789", "s.abcdef123456", "sk-ant-api03", "last-applied", "managedFields", `"value":"x"`} {
		if strings.Contains(s, leak) {
			t.Errorf("leaked %q: %s", leak, s)
		}
	}
	for _, keep := range []string{`"--port=80"`, `"-v"`, `"--token=[hidden]"`, `"--password","[hidden]"`, `"secretKeyRef"`, `"key":"password"`, `"note":"plain"`, `"name":"DB_PASSWORD"`} {
		if !strings.Contains(s, keep) {
			t.Errorf("lost %s: %s", keep, s)
		}
	}
}

func TestConfigMapValues(t *testing.T) {
	list := `{"kind":"ConfigMapList","items":[{"metadata":{"name":"app"},"data":{"DATABASE_URL":"postgres://a:b@c/d","mode":"fast"},"binaryData":{"cert":"AAAA"}}]}`
	b, _ := JSON([]byte(list), true)
	s := string(b)
	if strings.Contains(s, "fast") || strings.Contains(s, "AAAA") || strings.Contains(s, "postgres") {
		t.Fatalf("ConfigMap value leaked: %s", s)
	}
	if !strings.Contains(s, `"DATABASE_URL":"[hidden]"`) || !strings.Contains(s, `"mode":"[hidden]"`) {
		t.Fatalf("ConfigMap keys lost: %s", s)
	}
	one := `{"kind":"ConfigMap","metadata":{"name":"app"},"data":{"k":"v-value"}}`
	b, _ = JSON([]byte(one), false)
	if strings.Contains(string(b), "v-value") {
		t.Fatalf("a ConfigMap by its kind: %s", b)
	}
}

func TestText(t *testing.T) {
	in := "login ok token=abcdefghijk Authorization: Bearer abcdefghijklmnopqrstuv key AKI\x41ABCDEFGHIJKLMNOP ghp_" + strings.Repeat("a", 36) + " jwt ey\x4ahbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4fw"
	out := Text(in)
	for _, leak := range []string{"abcdefghijk ", "abcdefghijklmnopqrstuv", "AKI\x41ABCDEFGHIJKLMNOP", "ghp_aaaa", "SflKxwRJ"} {
		if strings.Contains(out, leak) {
			t.Errorf("leaked %q: %s", leak, out)
		}
	}
	if !strings.Contains(out, "login ok token=[REDACTED:assignment]") {
		t.Errorf("label lost: %s", out)
	}
}
