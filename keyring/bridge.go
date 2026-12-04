// Package main is devops-operator-keyring: the only process that reads root secrets from the OS keychain (SPEC §9.1.2).
//
// It answers one question on a unix socket, "the value of devops-operator/<workspace>/<item>", and only for items
// whose names are in the allow file that `devops-operator secret set` maintains. It has no list and no write call.
// Every get is logged with the task key; values never are.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"regexp"
	"strings"
	"time"
)

var (
	ErrLocked   = errors.New("locked")
	ErrNotFound = errors.New("not-found")

	wsRe   = regexp.MustCompile(`^[a-z0-9-]{1,64}$`)
	itemRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,127}$`)
	taskRe = regexp.MustCompile(`^[A-Za-z0-9#._-]{0,128}$`)
)

const maxLine = 4096

// Backend reads one keychain item by its service name.
type Backend interface {
	Get(service string) (string, error)
	Name() string
}

// Request is one JSON line from core.
type Request struct {
	Op        string `json:"op"`
	Workspace string `json:"workspace"`
	Item      string `json:"item"`
	Task      string `json:"task"`
}

// Response is one JSON line back.
type Response struct {
	OK    bool   `json:"ok"`
	Value string `json:"value,omitempty"`
	Error string `json:"error,omitempty"`
}

// Bridge serves gets for allowed items.
type Bridge struct {
	Backend   Backend
	AllowFile string
	Log       *log.Logger
	// PeerOK checks the process on the other end of the socket (same user on Linux).
	PeerOK func(net.Conn) error
}

// Service is the keychain service name of an item.
func Service(ws, item string) string { return "devops-operator/" + ws + "/" + item }

// allowed reads the allow file on every call: it is small, and an edit by `secret set` must take effect at once.
func (b *Bridge) allowed(ws, item string) (bool, error) {
	data, err := os.ReadFile(b.AllowFile)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	want := ws + "/" + item
	for _, line := range strings.Split(string(data), "\n") {
		if strings.TrimSpace(line) == want {
			return true, nil
		}
	}
	return false, nil
}

// Handle answers one request. It never returns a value it did not just read for an allowed item.
func (b *Bridge) Handle(r Request) Response {
	if r.Op != "get" {
		b.Log.Printf("refused op=%q", r.Op)
		return Response{Error: "unsupported: only get"}
	}
	if !wsRe.MatchString(r.Workspace) || !itemRe.MatchString(r.Item) || !taskRe.MatchString(r.Task) {
		b.Log.Printf("refused bad name")
		return Response{Error: "bad-request"}
	}
	ok, err := b.allowed(r.Workspace, r.Item)
	if err != nil {
		b.Log.Printf("get %s/%s task=%s -> allow file unreadable", r.Workspace, r.Item, r.Task)
		return Response{Error: "allow-file"}
	}
	if !ok {
		b.Log.Printf("get %s/%s task=%s -> not allowed", r.Workspace, r.Item, r.Task)
		return Response{Error: "not-allowed"}
	}
	v, err := b.Backend.Get(Service(r.Workspace, r.Item))
	switch {
	case errors.Is(err, ErrLocked):
		b.Log.Printf("get %s/%s task=%s -> locked", r.Workspace, r.Item, r.Task)
		return Response{Error: "locked"}
	case errors.Is(err, ErrNotFound):
		b.Log.Printf("get %s/%s task=%s -> not found", r.Workspace, r.Item, r.Task)
		return Response{Error: "not-found"}
	case err != nil:
		b.Log.Printf("get %s/%s task=%s -> backend error", r.Workspace, r.Item, r.Task)
		return Response{Error: "backend"}
	}
	b.Log.Printf("get %s/%s task=%s -> ok", r.Workspace, r.Item, r.Task)
	return Response{OK: true, Value: v}
}

// Serve handles one connection: JSON lines in, JSON lines out, until EOF or an idle minute.
func (b *Bridge) Serve(c net.Conn) {
	defer c.Close()
	if b.PeerOK != nil {
		if err := b.PeerOK(c); err != nil {
			b.Log.Printf("refused peer: %v", err)
			return
		}
	}
	rd := bufio.NewReaderSize(c, maxLine+1)
	enc := json.NewEncoder(c)
	for {
		_ = c.SetDeadline(time.Now().Add(time.Minute))
		line, err := rd.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			_ = enc.Encode(Response{Error: "bad-request"})
			return
		}
		if err != nil {
			if !errors.Is(err, io.EOF) {
				b.Log.Printf("read: %v", err)
			}
			return
		}
		var r Request
		dec := json.NewDecoder(strings.NewReader(string(line)))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&r); err != nil {
			_ = enc.Encode(Response{Error: "bad-request"})
			continue
		}
		if err := enc.Encode(b.Handle(r)); err != nil {
			return
		}
	}
}

// Listen creates the socket with owner-only permissions in an owner-only folder.
func Listen(path string) (net.Listener, error) {
	dir := path[:strings.LastIndex(path, "/")]
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, err
	}
	_ = os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func (b *Bridge) String() string {
	return fmt.Sprintf("keyring bridge (%s, allow file %s)", b.Backend.Name(), b.AllowFile)
}
