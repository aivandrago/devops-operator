package poller

import (
	"encoding/json"
	"regexp"
	"sort"
	"strings"
	"sync"
)

// The redactor of core (redact.ts): exact values first (longest first), then the patterns of well-known secret shapes.

type pattern struct {
	name string
	re   *regexp.Regexp
}

var patterns = []pattern{
	{"private-key", regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)},
	{"aws-access-key", regexp.MustCompile(`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`)},
	{"aws-secret", regexp.MustCompile(`(aws_secret_access_key|AWS_SECRET_ACCESS_KEY|SecretAccessKey)(["'\s:=]+)[A-Za-z0-9/+=]{40}`)},
	{"aws-session", regexp.MustCompile(`(aws_session_token|AWS_SESSION_TOKEN|SessionToken)(["'\s:=]+)[A-Za-z0-9/+=]{100,}`)},
	{"github-token", regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b`)},
	{"anthropic-key", regexp.MustCompile(`\bsk-ant-[A-Za-z0-9_-]{20,}\b`)},
	{"slack-token", regexp.MustCompile(`\bxox[abposr]-[A-Za-z0-9-]{10,}\b`)},
	{"atlassian-token", regexp.MustCompile(`\bATATT[A-Za-z0-9_\-=]{20,}\b`)},
	{"gcp-token", regexp.MustCompile(`\bya29\.[A-Za-z0-9_-]{20,}\b`)},
	{"jwt", regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b`)},
	{"bearer", regexp.MustCompile(`(?i)(Authorization:\s*Bearer\s+)[A-Za-z0-9._~+/=-]{16,}`)},
	{"url-password", regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^/\s:@]+:)[^@\s/]{3,}(@)`)},
	{"assignment", regexp.MustCompile(`(?i)(\b(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*["']?)[^\s"',;]{6,}`)},
}

// Redactor knows exact values (the sign-ins of the assignment) and the patterns.
type Redactor struct {
	mu     sync.Mutex
	values []string
	seen   map[string]bool
}

func NewRedactor() *Redactor { return &Redactor{seen: map[string]bool{}} }

// Add adds exact values; ones shorter than 6 characters are not secrets and would redact ordinary words.
func (r *Redactor) Add(vs ...string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, v := range vs {
		if jsLen(v) >= 6 && !r.seen[v] {
			r.seen[v] = true
			r.values = append(r.values, v)
		}
	}
}

func (r *Redactor) Redact(text string) string {
	r.mu.Lock()
	vs := append([]string(nil), r.values...)
	r.mu.Unlock()
	sort.SliceStable(vs, func(i, j int) bool { return jsLen(vs[i]) > jsLen(vs[j]) })
	out := text
	for _, v := range vs {
		out = strings.ReplaceAll(out, v, "[REDACTED]")
	}
	for _, p := range patterns {
		out = replace(p, out)
	}
	return out
}

func replace(p pattern, s string) string {
	ms := p.re.FindAllStringSubmatchIndex(s, -1)
	if ms == nil {
		return s
	}
	var b strings.Builder
	last := 0
	for _, m := range ms {
		b.WriteString(s[last:m[0]])
		var groups []string
		for g := 2; g+1 < len(m); g += 2 {
			if m[g] >= 0 {
				groups = append(groups, s[m[g]:m[g+1]])
			}
		}
		switch {
		case p.name == "url-password" && len(groups) >= 2:
			b.WriteString(groups[0] + "[REDACTED:" + p.name + "]" + groups[1])
		case len(groups) >= 1 && (p.name == "aws-secret" || p.name == "aws-session"):
			n := 2
			if len(groups) < 2 {
				n = len(groups)
			}
			b.WriteString(strings.Join(groups[:n], "") + "[REDACTED:" + p.name + "]")
		case len(groups) >= 1 && (p.name == "bearer" || p.name == "assignment"):
			b.WriteString(groups[0] + "[REDACTED:" + p.name + "]")
		default:
			b.WriteString("[REDACTED:" + p.name + "]")
		}
		last = m[1]
	}
	b.WriteString(s[last:])
	return b.String()
}

var lineSplit = regexp.MustCompile(`\r?\n`)

// SecretParts is secretParts of broker.ts: the value, its lines, the parts between colons, the strings of a JSON
// object; only pieces of 12 characters or more.
func SecretParts(v string) []string {
	var out []string
	seen := map[string]bool{}
	add := func(x string) {
		if !seen[x] {
			seen[x] = true
			out = append(out, x)
		}
	}
	add(v)
	add(strings.TrimSpace(v))
	for _, line := range lineSplit.Split(v, -1) {
		add(strings.TrimSpace(line))
		for _, p := range strings.Split(line, ":") {
			add(strings.TrimSpace(p))
		}
	}
	var j any
	if json.Unmarshal([]byte(v), &j) == nil {
		switch x := j.(type) {
		case map[string]any:
			for _, k := range jsKeys(objectKeys([]byte(v))) {
				if s, ok := x[k].(string); ok {
					add(s)
				}
			}
		case []any:
			for _, e := range x {
				if s, ok := e.(string); ok {
					add(s)
				}
			}
		}
	}
	res := out[:0]
	for _, x := range out {
		if jsLen(x) >= 12 {
			res = append(res, x)
		}
	}
	return res
}
