package poller

// Helpers that keep the Go pollers byte-for-byte with what the TypeScript pollers push: JavaScript's String(),
// slice() on UTF-16 code units, Date.parse / toISOString, encodeURIComponent and URLSearchParams, and the
// messages V8 gives a JSON.parse that fails (core shows them on the Pollers page).

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

// J is a decoded JSON object.
type J = map[string]any

// jsSlice is s.slice(0, n) on UTF-16 code units.
func jsSlice(s string, n int) string {
	if len(s) <= n { // fast path: bytes >= code units
		return s
	}
	u := utf16.Encode([]rune(s))
	if len(u) <= n {
		return s
	}
	return string(utf16.Decode(u[:n]))
}

// jsLen is s.length (UTF-16 code units).
func jsLen(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// capStr is cap(v, n) of the TypeScript: a string sliced, anything else the empty string.
func capStr(v any, n int) string {
	s, ok := v.(string)
	if !ok {
		return ""
	}
	return jsSlice(s, n)
}

// jsNumber formats a number as JavaScript's String(n) does.
func jsNumber(f float64) string {
	switch {
	case math.IsNaN(f):
		return "NaN"
	case math.IsInf(f, 1):
		return "Infinity"
	case math.IsInf(f, -1):
		return "-Infinity"
	case f == 0:
		return "0"
	}
	a := math.Abs(f)
	if a >= 1e21 || a < 1e-6 {
		s := strconv.FormatFloat(f, 'g', -1, 64)
		// Go: 1e+21, JS: 1e+21; Go: 1e-07, JS: 1e-7
		if i := strings.Index(s, "e"); i >= 0 {
			mant, exp := s[:i], s[i+1:]
			sign := exp[0]
			digits := strings.TrimLeft(exp[1:], "0")
			if digits == "" {
				digits = "0"
			}
			s = mant + "e" + string(sign) + digits
		}
		return s
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// jsString is String(v) for JSON values (undefined is nil here and prints "undefined", as String(undefined) does).
func jsString(v any) string {
	switch x := v.(type) {
	case nil:
		return "undefined"
	case string:
		return x
	case bool:
		if x {
			return "true"
		}
		return "false"
	case float64:
		return jsNumber(x)
	case json.Number:
		f, err := x.Float64()
		if err != nil {
			return x.String()
		}
		return jsNumber(f)
	case []any:
		parts := make([]string, len(x))
		for i, e := range x {
			if e != nil {
				parts[i] = jsString(e)
			}
		}
		return strings.Join(parts, ",")
	case map[string]any:
		return "[object Object]"
	}
	return fmt.Sprint(v)
}

// strOr is String(v ?? dflt): a missing or null value is the default.
func strOr(v any, dflt string) string {
	if v == nil {
		return dflt
	}
	return jsString(v)
}

// truthy is JavaScript's truthiness for JSON values.
func truthy(v any) bool {
	switch x := v.(type) {
	case nil:
		return false
	case bool:
		return x
	case string:
		return x != ""
	case float64:
		return x != 0 && !math.IsNaN(x)
	case json.Number:
		f, _ := x.Float64()
		return f != 0
	}
	return true
}

// obj is v as an object, or nil (v?.x on anything else is undefined).
func obj(v any) J {
	m, _ := v.(map[string]any)
	return m
}

func arr(v any) []any {
	a, _ := v.([]any)
	return a
}

// num is a JSON number as float64, and whether it is one.
func num(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil
	}
	return 0, false
}

var isoDate = regexp.MustCompile(`^([+-]\d{6}|\d{4})(?:-(\d{2})(?:-(\d{2}))?)?(?:T(\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$`)

// dateParse is Date.parse for the ISO 8601 forms the services send (RFC 3339 with any number of fraction digits, a
// date alone). Anything else is NaN, as V8 makes of most other strings the APIs here would not send.
func dateParse(s string) float64 {
	m := isoDate.FindStringSubmatch(s)
	if m == nil {
		return math.NaN()
	}
	atoi := func(x string, d int) int {
		if x == "" {
			return d
		}
		n, _ := strconv.Atoi(x)
		return n
	}
	year := atoi(m[1], 0)
	mon, day := atoi(m[2], 1), atoi(m[3], 1)
	h, mi, sec := atoi(m[4], 0), atoi(m[5], 0), atoi(m[6], 0)
	ms := 0
	if m[7] != "" {
		f := (m[7] + "000")[:3]
		ms, _ = strconv.Atoi(f)
	}
	if mon < 1 || mon > 12 || day < 1 || day > 31 || h > 24 || mi > 59 || sec > 59 || (h == 24 && (mi != 0 || sec != 0 || ms != 0)) {
		return math.NaN()
	}
	// a date alone is UTC; a date and time without an offset is local time (the pods run in UTC)
	loc := time.UTC
	t := time.Date(year, time.Month(mon), day, h, mi, sec, ms*1e6, loc)
	if t.Day() != day && h != 24 { // 2026-02-31
		return math.NaN()
	}
	if z := m[8]; z != "" && z != "Z" {
		sign := 1
		if z[0] == '-' {
			sign = -1
		}
		oh, _ := strconv.Atoi(z[1:3])
		om, _ := strconv.Atoi(z[len(z)-2:])
		t = t.Add(-time.Duration(sign*(oh*60+om)) * time.Minute)
	}
	return float64(t.UnixMilli())
}

// isoString is new Date(ms).toISOString().
func isoString(ms float64) string {
	return time.UnixMilli(int64(ms)).UTC().Format("2006-01-02T15:04:05.000Z")
}

// encodeURIComponent as in JavaScript.
func encodeURIComponent(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		if c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("-_.!~*'()", c) >= 0 {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// formEncode is one value of URLSearchParams.toString() (application/x-www-form-urlencoded).
func formEncode(s string) string {
	var b strings.Builder
	for _, c := range []byte(s) {
		switch {
		case c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.IndexByte("*-._", c) >= 0:
			b.WriteByte(c)
		case c == ' ':
			b.WriteByte('+')
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

// searchParams is new URLSearchParams(pairs).toString(), in the order given.
func searchParams(pairs ...string) string {
	parts := make([]string, 0, len(pairs)/2)
	for i := 0; i+1 < len(pairs); i += 2 {
		parts = append(parts, formEncode(pairs[i])+"="+formEncode(pairs[i+1]))
	}
	return strings.Join(parts, "&")
}

// parseJSON is JSON.parse: numbers as float64 (as JavaScript reads them), the V8 message when it is not JSON.
func parseJSON(text []byte) (any, error) {
	var v any
	d := json.NewDecoder(bytes.NewReader(text))
	if err := d.Decode(&v); err != nil {
		return nil, &jsSyntaxError{msg: v8JSONError(string(text))}
	}
	if d.More() || trailing(d) {
		return nil, &jsSyntaxError{msg: v8JSONError(string(text))}
	}
	return v, nil
}

func trailing(d *json.Decoder) bool {
	_, err := d.Token()
	return err == nil
}

type jsSyntaxError struct{ msg string }

func (e *jsSyntaxError) Error() string { return e.msg }

// v8JSONError is the message of V8's (Node 22) SyntaxError for JSON.parse(text), for the usual cases: empty input,
// an unexpected first token (an HTML page, a plain-text error), cut-off input.
func v8JSONError(text string) string {
	if strings.TrimSpace(text) == "" {
		return "Unexpected end of JSON input"
	}
	// find the first position a JSON parser stops at
	pos := badPos(text)
	if pos >= len(text) {
		return "Unexpected end of JSON input"
	}
	r := []rune(text[pos:])[0]
	tok := string(r)
	const ctx = 10
	src := []rune(text)
	rp := len([]rune(text[:pos]))
	var where string
	if len(src) <= ctx*2 {
		where = `"` + string(src) + `"`
	} else {
		start, end := rp-ctx, rp+ctx
		pre, post := "...", "..."
		if start <= 0 {
			start, pre = 0, ""
		}
		if end >= len(src) {
			end, post = len(src), ""
		}
		where = pre + `"` + string(src[start:end]) + `"` + post
	}
	return fmt.Sprintf("Unexpected token '%s', %s is not valid JSON", tok, where)
}

// badPos is the byte offset where text stops being JSON (len(text) when it is cut off).
func badPos(text string) int {
	d := json.NewDecoder(strings.NewReader(text))
	var v any
	err := d.Decode(&v)
	if se, ok := err.(*json.SyntaxError); ok {
		p := int(se.Offset) - 1
		if p < 0 {
			p = 0
		}
		if strings.Contains(se.Error(), "unexpected end") {
			return len(text)
		}
		return p
	}
	if err != nil {
		return len(text)
	}
	return int(d.InputOffset()) + len(text[d.InputOffset():]) - len(strings.TrimLeft(text[d.InputOffset():], " \t\r\n"))
}

// propErr is V8's TypeError for reading a property of undefined: what the TypeScript throws on an odd answer.
func propErr(prop string) error {
	return fmt.Errorf("Cannot read properties of undefined (reading '%s')", prop)
}

// sortedKeys are the keys of a JSON object in the order JavaScript enumerates them when the object came from
// JSON.parse: integer-like keys ascending, then the others in the order of the text. ordered keeps the text order.
func jsKeys(keys []string) []string {
	var ints []string
	var rest []string
	for _, k := range keys {
		if isArrayIndex(k) {
			ints = append(ints, k)
		} else {
			rest = append(rest, k)
		}
	}
	sortIndexKeys(ints)
	return append(ints, rest...)
}

func isArrayIndex(k string) bool {
	if k == "" || len(k) > 10 || (len(k) > 1 && k[0] == '0') {
		return false
	}
	for _, c := range k {
		if c < '0' || c > '9' {
			return false
		}
	}
	n, _ := strconv.ParseUint(k, 10, 64)
	return n < 4294967295
}

func sortIndexKeys(ks []string) {
	for i := 1; i < len(ks); i++ {
		for j := i; j > 0; j-- {
			a, _ := strconv.ParseUint(ks[j-1], 10, 64)
			b, _ := strconv.ParseUint(ks[j], 10, 64)
			if a <= b {
				break
			}
			ks[j-1], ks[j] = ks[j], ks[j-1]
		}
	}
}

// objectKeys reads the keys of the JSON object in raw in the order of the text (the first place of a repeated key).
func objectKeys(raw []byte) []string {
	d := json.NewDecoder(bytes.NewReader(raw))
	t, err := d.Token()
	if err != nil || t != json.Delim('{') {
		return nil
	}
	seen := map[string]bool{}
	var keys []string
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return keys
		}
		k, _ := t.(string)
		if !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
		var skip json.RawMessage
		if d.Decode(&skip) != nil {
			return keys
		}
	}
	return keys
}

// kv is one member of an object written in a fixed order, as JSON.stringify writes an object literal.
type kv struct {
	k string
	v any
}

// ordered is an object whose members keep their order when written.
type ordered []kv

func (o ordered) MarshalJSON() ([]byte, error) {
	var b bytes.Buffer
	b.WriteByte('{')
	n := 0
	for _, m := range o {
		if m.v == nil {
			continue // undefined members are left out; a JSON null is written with jsonNull
		}
		if n > 0 {
			b.WriteByte(',')
		}
		n++
		k, _ := stringify(m.k)
		b.Write(k)
		b.WriteByte(':')
		v, err := stringify(m.v)
		if err != nil {
			return nil, err
		}
		b.Write(v)
	}
	b.WriteByte('}')
	return b.Bytes(), nil
}

type nullT struct{}

func (nullT) MarshalJSON() ([]byte, error) { return []byte("null"), nil }

// jsonNull is a member written as null (JSON.stringify of null, not of undefined).
var jsonNull = nullT{}

// stringify is JSON.stringify: no HTML escaping (Go escapes < > & by default).
func stringify(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimRight(b.Bytes(), "\n"), nil
}
