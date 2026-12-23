package agent

// Redaction before anything leaves the cluster (SPEC §5.10.16). The text patterns are those of dop core's redactor
// (packages/core/src/redact.ts); core runs its own again on what arrives.

import (
	"encoding/json"
	"regexp"
	"strings"
)

const hidden = "[hidden]"

type pattern struct {
	name string
	re   *regexp.Regexp
	keep int // how many leading groups to keep (a label and a separator)
	tail bool
}

var patterns = []pattern{
	{name: "private-key", re: regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)},
	{name: "aws-access-key", re: regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
	{name: "aws-secret", re: regexp.MustCompile(`(aws_secret_access_key|AWS_SECRET_ACCESS_KEY|SecretAccessKey)(["'\s:=]+)[A-Za-z0-9/+=]{40}`), keep: 2},
	{name: "aws-session", re: regexp.MustCompile(`(aws_session_token|AWS_SESSION_TOKEN|SessionToken)(["'\s:=]+)[A-Za-z0-9/+=]{100,}`), keep: 2},
	{name: "github-token", re: regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b`)},
	{name: "anthropic-key", re: regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{20,}\b`)},
	{name: "slack-token", re: regexp.MustCompile(`\bxox[abposr]-[A-Za-z0-9-]{10,}\b`)},
	{name: "atlassian-token", re: regexp.MustCompile(`\bATATT[A-Za-z0-9_\-=]{20,}\b`)},
	{name: "gcp-token", re: regexp.MustCompile(`\bya29\.[A-Za-z0-9_-]{20,}\b`)},
	{name: "jwt", re: regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)},
	{name: "bearer", re: regexp.MustCompile(`(?i)(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}`), keep: 1},
	{name: "url-password", re: regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^/\s:@]+:)[^@\s/]{3,}(@)`), keep: 1, tail: true},
	{name: "assignment", re: regexp.MustCompile(`(?i)(\b(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?)[^\s"',;]{6,}`), keep: 1},
}

// Text removes known secret shapes from free text: log lines, event messages, annotation values.
func Text(s string) string {
	for _, p := range patterns {
		if !p.re.MatchString(s) {
			continue
		}
		p := p
		s = p.re.ReplaceAllStringFunc(s, func(m string) string {
			g := p.re.FindStringSubmatch(m)
			out := ""
			for i := 1; i <= p.keep && i < len(g); i++ {
				out += g[i]
			}
			out += "[REDACTED:" + p.name + "]"
			if p.tail && len(g) > 1 {
				out += g[len(g)-1]
			}
			return out
		})
	}
	return s
}

var (
	secretKey  = regexp.MustCompile(`(?i)(token|secret|passw|pwd|api[-_]?key|private[-_]?key|credential|auth|cert|\bkey$|[-_.]key$)`)
	secretFlag = regexp.MustCompile(`(?i)^--?([a-z0-9][-a-z0-9_.]*)?(token|secret|passw(or)?d|pwd|api[-_]?key|private[-_]?key|credentials?|auth[-_]?key|access[-_]?key|client[-_]?secret)([=:](.*))?$`)
)

// arg hides the value of a secret-looking command argument; it says whether the next argument is that value.
func arg(a string) (string, bool) {
	m := secretFlag.FindStringSubmatch(a)
	if m == nil {
		return Text(a), false
	}
	if m[4] != "" { // --token=value
		i := strings.IndexAny(a, "=:")
		return a[:i+1] + hidden, false
	}
	return a, true // --token value
}

func args(v []any) []any {
	out := make([]any, len(v))
	next := false
	for i, x := range v {
		s, ok := x.(string)
		if !ok {
			out[i] = x
			continue
		}
		if next {
			out[i], next = hidden, false
			continue
		}
		out[i], next = arg(s)
	}
	return out
}

// Object redacts a decoded API object or list: env values, ConfigMap data values, secret-looking annotations and
// arguments, managedFields, and every other string through Text. `configMaps`: the object (or list) is of ConfigMaps.
func Object(v any, configMaps bool) any {
	return walk(v, "", configMaps)
}

func walk(v any, key string, cm bool) any {
	switch x := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		isCM := cm || x["kind"] == "ConfigMap"
		for k, y := range x {
			switch {
			case k == "managedFields":
				continue
			case k == "annotations":
				out[k] = annotations(y)
			case (k == "data" || k == "binaryData") && isCM:
				out[k] = keysOnly(y)
			case k == "env":
				out[k] = env(y)
			case k == "args" || k == "command":
				if a, ok := y.([]any); ok {
					out[k] = args(a)
				} else {
					out[k] = walk(y, k, cm)
				}
			case k == "items":
				// a list keeps its kind for its items: a ConfigMapList's items are ConfigMaps
				isList := cm || x["kind"] == "ConfigMapList"
				out[k] = walk(y, k, isList)
			default:
				out[k] = walk(y, k, false)
			}
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, y := range x {
			out[i] = walk(y, key, cm)
		}
		return out
	case string:
		return Text(x)
	default:
		return v
	}
}

func keysOnly(v any) any {
	m, ok := v.(map[string]any)
	if !ok {
		return hidden
	}
	out := make(map[string]any, len(m))
	for k := range m {
		out[k] = hidden
	}
	return out
}

func env(v any) any {
	a, ok := v.([]any)
	if !ok {
		return walk(v, "env", false)
	}
	out := make([]any, len(a))
	for i, e := range a {
		m, ok := e.(map[string]any)
		if !ok {
			out[i] = walk(e, "", false)
			continue
		}
		n := walk(m, "", false).(map[string]any)
		if _, has := m["value"]; has {
			n["value"] = hidden
		}
		out[i] = n
	}
	return out
}

func annotations(v any) any {
	m, ok := v.(map[string]any)
	if !ok {
		return walk(v, "annotations", false)
	}
	out := make(map[string]any, len(m))
	for k, y := range m {
		if k == "kubectl.kubernetes.io/last-applied-configuration" {
			continue
		}
		s, _ := y.(string)
		name := k[strings.LastIndex(k, "/")+1:]
		switch {
		case secretKey.MatchString(name):
			out[k] = hidden
		case Text(s) != s:
			out[k] = hidden
		case len(s) > 500:
			out[k] = s[:500] + "…"
		default:
			out[k] = s
		}
	}
	return out
}

// JSON redacts an API answer that is JSON; anything else goes through Text.
func JSON(body []byte, configMaps bool) ([]byte, bool) {
	var v any
	if err := json.Unmarshal(body, &v); err != nil {
		return []byte(Text(string(body))), false
	}
	b, err := json.Marshal(Object(v, configMaps))
	if err != nil {
		return []byte(Text(string(body))), false
	}
	return b, true
}
