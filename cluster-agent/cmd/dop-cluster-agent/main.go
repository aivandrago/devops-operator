// Command dop-cluster-agent is the DOP Cluster Agent: it reads the cluster it runs in and nothing else, and
// connects out to dop (SPEC §5.10.16).
//
//	dop-cluster-agent [run]       the agent (in its pod)
//	dop-cluster-agent check PATH  says whether the allow-list lets PATH through, and the path it would send
//	dop-cluster-agent health      exit 0 while the loop ran within the last 3 minutes (the liveness probe)
//	dop-cluster-agent version
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"hypersurgery.dev/dop-cluster-agent/internal/agent"
)

const alive = "/tmp/alive"

func scope() []string {
	var out []string
	for _, n := range strings.Split(os.Getenv("DCA_NAMESPACES"), ",") {
		if n = strings.TrimSpace(n); n != "" {
			out = append(out, n)
		}
	}
	return out
}

func main() {
	cmd := "run"
	if len(os.Args) > 1 {
		cmd = os.Args[1]
	}
	switch cmd {
	case "version", "--version":
		fmt.Println("dop-cluster-agent", agent.Version)
	case "check":
		if len(os.Args) != 3 {
			fmt.Fprintln(os.Stderr, "usage: dop-cluster-agent check <path>")
			os.Exit(2)
		}
		q, err := agent.Check(os.Args[2], scope())
		if err != nil {
			fmt.Println(err)
			os.Exit(1)
		}
		fmt.Println("allowed:", q.Path)
	case "health":
		st, err := os.Stat(alive)
		if err != nil || time.Since(st.ModTime()) > 3*time.Minute {
			os.Exit(1)
		}
	case "run":
		lg := log.New(os.Stderr, "", log.LstdFlags|log.LUTC)
		dir := os.Getenv("DCA_IDENTITY_DIR")
		if dir == "" {
			dir = "/etc/dop-cluster-agent"
		}
		id, err := agent.ReadIdentity(dir)
		if err != nil {
			lg.Fatalf("identity in %s: %v", dir, err)
		}
		k, err := agent.InCluster(scope())
		if err != nil {
			lg.Fatal(err)
		}
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
		defer stop()
		_ = os.WriteFile(alive, nil, 0o600)
		lg.Printf("dop-cluster-agent %s: cluster %s, dop %s, namespaces %s", agent.Version, id.Cluster, id.URL, map[bool]string{true: "all", false: strings.Join(k.Scope(), ",")}[len(k.Scope()) == 0])
		a := &agent.Agent{Kube: k, Link: agent.NewLink(id), Log: lg, Alive: alive}
		err = a.Run(ctx)
		var refused *agent.IdentityRefused
		if errors.As(err, &refused) {
			// a definite no: end with exit 1, so the pod shows it (CrashLoopBackOff) instead of a quiet retry for ever
			os.Exit(1)
		}
		if errors.Is(err, agent.ErrRemoved) {
			// removed in dop: stay idle instead of restarting into the same answer
			t := time.NewTicker(time.Minute)
			defer t.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-t.C:
					_ = os.Chtimes(alive, time.Now(), time.Now())
				}
			}
		}
	default:
		fmt.Fprintf(os.Stderr, "unknown command %s\n", cmd)
		os.Exit(2)
	}
}
