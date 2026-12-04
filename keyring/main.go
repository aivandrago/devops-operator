package main

import (
	"flag"
	"log"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
)

func defaultPaths() (string, string) {
	run := os.Getenv("XDG_RUNTIME_DIR")
	if run == "" {
		run = filepath.Join(os.TempDir(), "devops-operator-"+itoa(os.Getuid()))
	}
	cfg, err := os.UserConfigDir()
	if err != nil {
		cfg = "."
	}
	return filepath.Join(run, "devops-operator", "keyring.sock"), filepath.Join(cfg, "devops-operator", "keyring-allow")
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	s := ""
	for ; n > 0; n /= 10 {
		s = string(rune('0'+n%10)) + s
	}
	return s
}

func main() {
	sock, allow := defaultPaths()
	flag.StringVar(&sock, "socket", sock, "unix socket core connects to")
	flag.StringVar(&allow, "allow", allow, "file with the allowed <workspace>/<item> names, one per line")
	flag.Parse()

	lg := log.New(os.Stderr, "keyring ", log.LstdFlags|log.LUTC)
	be, err := DefaultBackend()
	if err != nil {
		lg.Fatal(err)
	}
	b := &Bridge{Backend: be, AllowFile: allow, Log: lg, PeerOK: SameUser}
	l, err := Listen(sock)
	if err != nil {
		lg.Fatal(err)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() { <-sig; l.Close(); os.Remove(sock); os.Exit(0) }()
	lg.Printf("%s listening on %s", b, sock)
	for {
		c, err := l.Accept()
		if err != nil {
			lg.Fatal(err)
		}
		go b.Serve(c)
	}
}
