// dop-pollers: the pollers of devops-operator core in a pod of their own (SPEC §11.1.1), one static binary. It speaks
// the same protocol to core as `dop server poller` and takes the same flags; core cannot tell them apart.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"

	"hypersurgery.dev/dop-pollers/internal/poller"
)

const help = `dop-pollers: run core's pollers in a process of their own (DOP_POLLERS=external on core)

usage:
  dop-pollers [poller] --core <url> --token-file <file> [--group intakes|sources|checks|all] [--only <id,…>] [--pod <name>] [--ws <profile>]
  dop-pollers version

  --core        core's internal API, e.g. http://core:8771 (serve --internal-listen), or its one address
  --token-file  a poller token: core's DOP_POLLER_TOKEN_FILE, or one from "api token add-poller <name>"
  --group       which pollers: intakes (Jira, Linear, Gitea tickets and comments), sources (Alertmanager reads and
                the operators in the cluster), checks (the looks of the waits: CI checks, ticket status, HTTP, DNS),
                or all (default); several with commas
  --only        only these pollers, by their id on the Pollers page (intake:jira:platform, source:alerts, watch:http…)
  --pod         the name shown on the Pollers page (default: HOSTNAME, the pod's name)
  --ws          the profile, when core serves several on one address

It asks core for its assignment with a heartbeat (every 15 s), reads those services and pushes what it read to core.
With DOP_POLLER_EGRESS=proxy on core, every call goes through core's egress proxy, to the hosts of its assignment only.
Credential checks, the state of the waits, Slack, the flow scan and credential delivery stay in core.`

var bools = map[string]bool{"help": true}

// parse is the flag reader of the TypeScript CLI: --k v, --k=v.
func parse(args []string) (pos []string, f map[string]string) {
	f = map[string]string{}
	for i := 0; i < len(args); i++ {
		a := args[i]
		if strings.HasPrefix(a, "--") {
			k, v, has := strings.Cut(a[2:], "=")
			if !has {
				if bools[k] {
					v = "true"
				} else if i+1 < len(args) {
					i++
					v = args[i]
				}
			}
			f[k] = v
			continue
		}
		pos = append(pos, a)
	}
	return
}

var coreRe = regexp.MustCompile(`^https?://[^/\s]+(/[^\s]*)?$`)
var podRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)

func run(args []string, stdout, stderr io.Writer, ctx context.Context) int {
	// the forms of the Node CLI: `dop server poller …` and the older `poller …`
	if len(args) > 1 && args[0] == "server" && args[1] == "poller" {
		args = args[1:]
	}
	if len(args) > 0 && args[0] == "poller" {
		args = args[1:]
	}
	if len(args) > 0 && (args[0] == "version" || args[0] == "--version") {
		fmt.Fprintln(stdout, "dop-pollers", poller.Version)
		return 0
	}
	pos, fl := parse(args)
	if (len(pos) > 0 && pos[0] == "help") || fl["help"] != "" {
		fmt.Fprintln(stdout, help)
		return 0
	}
	errf := func(s string) { fmt.Fprintln(stderr, s) }
	c := fl["core"]
	if c == "" {
		c = os.Getenv("DOP_CORE")
	}
	if c == "" || !coreRe.MatchString(c) {
		errf("--core http(s)://host:port")
		return 2
	}
	core := strings.TrimRight(c, "/")
	if fl["ws"] != "" {
		core += "/w/" + fl["ws"]
	}
	group := fl["group"]
	if group == "" {
		group = "all"
	}
	var groups []string
	if group == "all" {
		groups = poller.Groups
	} else {
		for _, g := range strings.Split(group, ",") {
			if g = strings.TrimSpace(g); g != "" {
				groups = append(groups, g)
			}
		}
	}
	var bad []string
	for _, g := range groups {
		if g != "intakes" && g != "sources" && g != "checks" {
			bad = append(bad, g)
		}
	}
	if len(bad) > 0 || len(groups) == 0 {
		extra := ""
		for _, b := range bad {
			if b == "probes" {
				extra = " (credential checks stay in core: they mint with every root secret)"
			}
		}
		errf("--group is intakes, sources, checks or all" + extra)
		return 2
	}
	var only []string
	for _, x := range strings.Split(fl["only"], ",") {
		if x = strings.TrimSpace(x); x != "" {
			only = append(only, x)
		}
	}
	pod := fl["pod"]
	if pod == "" {
		pod = os.Getenv("HOSTNAME")
	}
	if pod == "" {
		pod, _ = os.Hostname()
	}
	if !podRe.MatchString(pod) {
		errf("--pod: letters, digits, . _ - (at most 63)")
		return 2
	}
	file := fl["token-file"]
	if file == "" {
		file = os.Getenv("DOP_POLLER_TOKEN_FILE")
	}
	if file == "" {
		errf("--token-file <file> is needed")
		return 2
	}
	b, err := os.ReadFile(file)
	if err != nil {
		errf("no token file " + file)
		return 2
	}
	token := strings.TrimSpace(string(b))
	if len(token) < 32 {
		errf("the token in " + file + " is too short")
		return 2
	}
	o := poller.Options{Core: core, Token: token, Pod: pod, Groups: groups, Only: only, Log: errf, Version: "go-" + poller.Version}
	if k := poller.InCluster(nil); k != nil {
		o.Kube = k
		// through core's egress proxy (DOP_POLLER_EGRESS=proxy) the Kubernetes API is tunnelled too
		o.KubeFor = func(r poller.ProxyRoute) poller.KubeAPI { return poller.InCluster(&r) }
	}
	r := poller.NewRunner(o)
	onlyS := ""
	if len(only) > 0 {
		onlyS = " (only " + strings.Join(only, ", ") + ")"
	}
	fmt.Fprintf(stdout, "dop server poller %s: %s%s for %s\n", pod, strings.Join(groups, ", "), onlyS, regexp.MustCompile(`//[^@/]*@`).ReplaceAllString(core, "//"))
	if err := r.Serve(ctx); err != nil {
		errf(err.Error())
		return 1
	}
	return 0
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	os.Exit(run(os.Args[1:], os.Stdout, os.Stderr, ctx))
}
