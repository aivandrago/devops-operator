package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"log"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type fake struct {
	items  map[string]string
	locked bool
	calls  []string
}

func (f *fake) Name() string { return "fake" }
func (f *fake) Get(s string) (string, error) {
	f.calls = append(f.calls, s)
	if f.locked {
		return "", ErrLocked
	}
	v, ok := f.items[s]
	if !ok {
		return "", ErrNotFound
	}
	return v, nil
}

func setup(t *testing.T) (*Bridge, *fake, *bytes.Buffer, string) {
	dir := t.TempDir()
	allow := filepath.Join(dir, "allow")
	if err := os.WriteFile(allow, []byte("acme/aws-source\nacme/missing\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f := &fake{items: map[string]string{
		"devops-operator/acme/aws-source":   "AKIAROOTSECRET123",
		"devops-operator/globex/gh-app-key": "GLOBEXKEY",
	}}
	var logs bytes.Buffer
	return &Bridge{Backend: f, AllowFile: allow, Log: log.New(&logs, "", 0), PeerOK: SameUser}, f, &logs, allow
}

func TestHandle(t *testing.T) {
	b, f, logs, allow := setup(t)
	cases := []struct {
		r    Request
		want Response
	}{
		{Request{Op: "get", Workspace: "acme", Item: "aws-source", Task: "PLAT-7"}, Response{OK: true, Value: "AKIAROOTSECRET123"}},
		{Request{Op: "get", Workspace: "globex", Item: "gh-app-key", Task: "PLAT-7"}, Response{Error: "not-allowed"}},
		{Request{Op: "get", Workspace: "acme", Item: "missing"}, Response{Error: "not-found"}},
		{Request{Op: "list", Workspace: "acme"}, Response{Error: "unsupported: only get"}},
		{Request{Op: "set", Workspace: "acme", Item: "aws-source"}, Response{Error: "unsupported: only get"}},
		{Request{Op: "get", Workspace: "../etc", Item: "aws-source"}, Response{Error: "bad-request"}},
		{Request{Op: "get", Workspace: "acme", Item: "aws-source/../x"}, Response{Error: "bad-request"}},
	}
	for _, c := range cases {
		if got := b.Handle(c.r); got != c.want {
			t.Errorf("%+v: got %+v, want %+v", c.r, got, c.want)
		}
	}
	// the globex item was never read: the allow file is checked before the keychain
	for _, s := range f.calls {
		if strings.Contains(s, "globex") {
			t.Errorf("read a not-allowed item: %s", s)
		}
	}
	f.locked = true
	if got := b.Handle(Request{Op: "get", Workspace: "acme", Item: "aws-source"}); got.Error != "locked" {
		t.Errorf("locked: %+v", got)
	}
	os.Remove(allow)
	if got := b.Handle(Request{Op: "get", Workspace: "acme", Item: "aws-source"}); got.Error != "not-allowed" {
		t.Errorf("no allow file must allow nothing: %+v", got)
	}
	if strings.Contains(logs.String(), "AKIAROOTSECRET123") {
		t.Error("a value reached the log")
	}
	if !strings.Contains(logs.String(), "get acme/aws-source task=PLAT-7 -> ok") {
		t.Errorf("get not logged with the task key:\n%s", logs.String())
	}
}

func TestSocket(t *testing.T) {
	b, _, logs, _ := setup(t)
	sock := filepath.Join(t.TempDir(), "run", "keyring.sock")
	l, err := Listen(sock)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if st, _ := os.Stat(sock); st.Mode().Perm() != 0o600 {
		t.Errorf("socket mode %v", st.Mode().Perm())
	}
	if st, _ := os.Stat(filepath.Dir(sock)); st.Mode().Perm() != 0o700 {
		t.Errorf("folder mode %v", st.Mode().Perm())
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go b.Serve(c)
		}
	}()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	rd := bufio.NewReader(c)
	ask := func(line string) Response {
		if _, err := c.Write([]byte(line + "\n")); err != nil {
			t.Fatal(err)
		}
		out, err := rd.ReadBytes('\n')
		if err != nil {
			t.Fatal(err)
		}
		var r Response
		if err := json.Unmarshal(out, &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := ask(`{"op":"get","workspace":"acme","item":"aws-source","task":"PLAT-7"}`); !r.OK || r.Value != "AKIAROOTSECRET123" {
		t.Errorf("get over the socket: %+v", r)
	}
	if r := ask(`{"op":"get","workspace":"acme","item":"aws-source","extra":1}`); r.Error != "bad-request" {
		t.Errorf("unknown field: %+v", r)
	}
	if r := ask(`not json`); r.Error != "bad-request" {
		t.Errorf("garbage: %+v", r)
	}
	if r := ask(`{"op":"get","workspace":"acme","item":"missing"}`); r.Error != "not-found" {
		t.Errorf("the connection must survive bad lines: %+v", r)
	}
	if _, err := c.Write([]byte(strings.Repeat("x", maxLine+10) + "\n")); err != nil {
		t.Fatal(err)
	}
	out, _ := rd.ReadBytes('\n')
	if !strings.Contains(string(out), "bad-request") {
		t.Errorf("oversized line: %s", out)
	}
	if strings.Contains(logs.String(), "AKIAROOTSECRET123") {
		t.Error("a value reached the log")
	}
}
