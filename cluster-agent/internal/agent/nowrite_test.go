package agent

// The source has no write path to the Kubernetes API (SPEC §5.10.16), checked on the syntax tree:
//   - no import of os/exec, syscall-level process control, unsafe, net/rpc, reflect-based calls, k8s.io or sigs.k8s.io;
//   - exactly one http.NewRequest* call reads the service account token's function, kube.go get(), and its method is the
//     literal "GET"; the token path (saDir, "/token") appears only in kube.go;
//   - no PUT, PATCH or DELETE anywhere; POST only in link.go (to dop), and link.go never touches the Kube type;
//   - the http.Client of Kube is used only in get().

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

type file struct {
	name string
	f    *ast.File
}

func sources(t *testing.T) []file {
	t.Helper()
	var out []file
	fs := token.NewFileSet()
	for _, dir := range []string{".", "../../cmd/dop-cluster-agent"} {
		names, _ := filepath.Glob(filepath.Join(dir, "*.go"))
		for _, n := range names {
			if strings.HasSuffix(n, "_test.go") {
				continue
			}
			src, err := os.ReadFile(n)
			if err != nil {
				t.Fatal(err)
			}
			f, err := parser.ParseFile(fs, n, src, 0)
			if err != nil {
				t.Fatal(err)
			}
			out = append(out, file{filepath.Base(n), f})
		}
	}
	if len(out) < 6 {
		t.Fatalf("only %d source files found", len(out))
	}
	return out
}

func TestNoWriteImports(t *testing.T) {
	forbidden := []string{"os/exec", "unsafe", "net/rpc", "plugin", "reflect", "k8s.io/", "sigs.k8s.io/", "golang.org/x/sys"}
	for _, f := range sources(t) {
		for _, im := range f.f.Imports {
			p, _ := strconv.Unquote(im.Path.Value)
			for _, b := range forbidden {
				if p == b || strings.HasPrefix(p, b) && strings.HasSuffix(b, "/") {
					t.Errorf("%s imports %s", f.name, p)
				}
			}
			if p == "syscall" && f.name != "main.go" {
				t.Errorf("%s imports syscall (only main.go may, for SIGTERM)", f.name)
			}
		}
	}
}

func TestOneGetToTheAPIServer(t *testing.T) {
	requests := 0
	for _, f := range sources(t) {
		ast.Inspect(f.f, func(n ast.Node) bool {
			switch x := n.(type) {
			case *ast.BasicLit:
				if x.Kind == token.STRING {
					v, _ := strconv.Unquote(x.Value)
					switch strings.ToUpper(v) {
					case "PUT", "PATCH", "DELETE":
						t.Errorf("%s: literal %s", f.name, v)
					case "POST":
						t.Errorf("%s: literal POST (use http.MethodPost, only in link.go)", f.name)
					}
					if (strings.Contains(v, "kubernetes.io/serviceaccount") || v == "/token") && f.name != "kube.go" {
						t.Errorf("%s: names the service account token (%s)", f.name, v)
					}
				}
			case *ast.SelectorExpr:
				if id, ok := x.X.(*ast.Ident); ok && id.Name == "http" {
					switch x.Sel.Name {
					case "MethodPut", "MethodPatch", "MethodDelete", "MethodConnect":
						t.Errorf("%s: http.%s", f.name, x.Sel.Name)
					case "MethodPost":
						if f.name != "link.go" {
							t.Errorf("%s: http.MethodPost outside link.go", f.name)
						}
					case "Post", "PostForm", "Put":
						t.Errorf("%s: http.%s", f.name, x.Sel.Name)
					}
				}
				if x.Sel.Name == "saDir" && f.name != "kube.go" {
					t.Errorf("%s: uses saDir", f.name)
				}
			case *ast.CallExpr:
				sel, ok := x.Fun.(*ast.SelectorExpr)
				if !ok {
					return true
				}
				if id, ok := sel.X.(*ast.Ident); ok && id.Name == "http" && strings.HasPrefix(sel.Sel.Name, "NewRequest") {
					if f.name == "link.go" {
						return true
					}
					if f.name != "kube.go" {
						t.Errorf("%s: an HTTP request outside kube.go and link.go", f.name)
						return true
					}
					requests++
					m := x.Args[0]
					if sel.Sel.Name == "NewRequestWithContext" {
						m = x.Args[1]
					}
					lit, ok := m.(*ast.BasicLit)
					if !ok || lit.Value != `"GET"` {
						t.Errorf("kube.go: a request whose method is not the literal \"GET\"")
					}
					if body, ok := x.Args[len(x.Args)-1].(*ast.Ident); !ok || body.Name != "nil" {
						t.Errorf("kube.go: a request with a body")
					}
				}
				// the API client is used only by get()
				if inner, ok := sel.X.(*ast.SelectorExpr); ok && inner.Sel.Name == "client" && f.name == "kube.go" && sel.Sel.Name != "Do" {
					t.Errorf("kube.go: k.client.%s", sel.Sel.Name)
				}
			}
			return true
		})
		if f.name == "link.go" {
			ast.Inspect(f.f, func(n ast.Node) bool {
				if id, ok := n.(*ast.Ident); ok && (id.Name == "Kube" || id.Name == "get") {
					t.Errorf("link.go refers to %s", id.Name)
				}
				return true
			})
		}
	}
	if requests != 1 {
		t.Errorf("%d requests to the API server in kube.go, want exactly 1", requests)
	}
	// get() is called only from Get(): every read goes through Check
	callers := 0
	for _, f := range sources(t) {
		ast.Inspect(f.f, func(n ast.Node) bool {
			fd, ok := n.(*ast.FuncDecl)
			if !ok || fd.Body == nil {
				return true
			}
			ast.Inspect(fd.Body, func(m ast.Node) bool {
				if c, ok := m.(*ast.CallExpr); ok {
					if s, ok := c.Fun.(*ast.SelectorExpr); ok && s.Sel.Name == "get" {
						callers++
						if fd.Name.Name != "Get" {
							t.Errorf("%s: %s calls get() directly, past Check", f.name, fd.Name.Name)
						}
					}
				}
				return true
			})
			return false
		})
	}
	if callers != 1 {
		t.Errorf("get() is called %d times, want 1 (from Get)", callers)
	}
}
