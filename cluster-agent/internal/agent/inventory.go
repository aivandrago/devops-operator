package agent

// The inventory and the events, read with the same checked GET as any query.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"
)

// Report is the body of POST report.
type Report struct {
	Inventory *Inventory `json:"inventory,omitempty"`
	Events    []Event    `json:"events,omitempty"`
	Results   []Result   `json:"results,omitempty"`
	Errors    []string   `json:"errors,omitempty"`
}

// Result answers one query.
type Result struct {
	ID      string  `json:"id"`
	Answer  *Answer `json:"answer,omitempty"`
	Refused string  `json:"refused,omitempty"`
	Error   string  `json:"error,omitempty"`
	Ms      int64   `json:"ms"`
}

// Inventory is a short picture of the cluster: no specs, no values.
type Inventory struct {
	At         int64    `json:"at"`
	Hash       string   `json:"hash"`
	Kubernetes string   `json:"kubernetes,omitempty"`
	Nodes      []Node   `json:"nodes"`
	Namespaces []string `json:"namespaces"`
	// ClusterEnv: the environment label (env, environment, app.kubernetes.io/environment) every node has alike.
	ClusterEnv string `json:"clusterEnv,omitempty"`
	// NamespaceEnv: namespace -> the value of its environment label, for the namespaces that have one.
	NamespaceEnv map[string]string `json:"namespaceEnv,omitempty"`
	Workloads    []Workload        `json:"workloads"`
	Services     []Service         `json:"services"`
	Ingresses    []Ingress         `json:"ingresses"`
	Pods         map[string]int    `json:"pods"`
	NotReady     []PodState        `json:"notReady"`
	Partial      []string          `json:"partial,omitempty"`
}

type Node struct {
	Name     string   `json:"name"`
	Ready    bool     `json:"ready"`
	Pressure []string `json:"pressure,omitempty"`
	Cordoned bool     `json:"cordoned,omitempty"`
	Roles    []string `json:"roles,omitempty"`
	CPU      string   `json:"cpu"`
	Memory   string   `json:"memory"`
	Kubelet  string   `json:"kubelet"`
	OS       string   `json:"os,omitempty"`
	Arch     string   `json:"arch,omitempty"`
}

type Workload struct {
	Kind      string   `json:"kind"`
	Namespace string   `json:"namespace"`
	Name      string   `json:"name"`
	Ready     int      `json:"ready"`
	Desired   int      `json:"desired"`
	Images    []string `json:"images"`
	App       string   `json:"app,omitempty"`
}

type Service struct {
	Namespace string   `json:"namespace"`
	Name      string   `json:"name"`
	Type      string   `json:"type"`
	Ports     []string `json:"ports"`
}

type Ingress struct {
	Namespace string   `json:"namespace"`
	Name      string   `json:"name"`
	Hosts     []string `json:"hosts"`
}

type PodState struct {
	Namespace string `json:"namespace"`
	Name      string `json:"name"`
	Phase     string `json:"phase"`
	Reason    string `json:"reason,omitempty"`
	Restarts  int    `json:"restarts"`
	Node      string `json:"node,omitempty"`
}

// Event is one Kubernetes event, short.
type Event struct {
	UID       string `json:"uid"`
	At        string `json:"at"`
	Type      string `json:"type"`
	Reason    string `json:"reason"`
	Kind      string `json:"kind"`
	Namespace string `json:"namespace,omitempty"`
	Name      string `json:"name"`
	Message   string `json:"message"`
	Count     int    `json:"count,omitempty"`
}

const (
	maxNotReady  = 100
	maxWorkloads = 1000
	maxEvents    = 200
)

type obj struct {
	Metadata struct {
		Name      string            `json:"name"`
		Namespace string            `json:"namespace"`
		UID       string            `json:"uid"`
		Labels    map[string]string `json:"labels"`
		Created   string            `json:"creationTimestamp"`
	} `json:"metadata"`
	Spec   json.RawMessage `json:"spec"`
	Status json.RawMessage `json:"status"`
	// events
	Type           string `json:"type"`
	Reason         string `json:"reason"`
	Message        string `json:"message"`
	Count          int    `json:"count"`
	LastTimestamp  string `json:"lastTimestamp"`
	EventTime      string `json:"eventTime"`
	InvolvedObject struct {
		Kind      string `json:"kind"`
		Namespace string `json:"namespace"`
		Name      string `json:"name"`
	} `json:"involvedObject"`
}

// list reads every page of one kind, in every namespace of the scope.
func (k *Kube) list(ctx context.Context, group, version, plural string, namespaced bool) ([]obj, error) {
	pre := "/api/" + version
	if group != "" {
		pre = "/apis/" + group + "/" + version
	}
	where := []string{""}
	if namespaced && len(k.scope) > 0 {
		where = k.scope
	}
	var all []obj
	for _, ns := range where {
		p := pre
		if ns != "" {
			p += "/namespaces/" + ns
		}
		p += "/" + plural
		cont := ""
		for page := 0; page < 20; page++ {
			q := p + "?limit=500"
			if cont != "" {
				q += "&continue=" + url.QueryEscape(cont)
			}
			a, err := k.Get(ctx, q)
			if err != nil {
				return all, err
			}
			if a.Status != 200 {
				return all, fmt.Errorf("%s: the API server answered %d", plural, a.Status)
			}
			var l struct {
				Items    []obj `json:"items"`
				Metadata struct {
					Continue string `json:"continue"`
				} `json:"metadata"`
			}
			if err := json.Unmarshal([]byte(a.Body), &l); err != nil {
				return all, err
			}
			all = append(all, l.Items...)
			if cont = l.Metadata.Continue; cont == "" {
				break
			}
		}
	}
	return all, nil
}

// ReadInventory reads the short picture; a kind that cannot be read is named in Partial.
func (k *Kube) ReadInventory(ctx context.Context) *Inventory {
	inv := &Inventory{At: time.Now().UnixMilli(), Pods: map[string]int{}, Nodes: []Node{}, Namespaces: []string{}, Workloads: []Workload{}, Services: []Service{}, Ingresses: []Ingress{}, NotReady: []PodState{}}
	miss := func(what string, err error) { inv.Partial = append(inv.Partial, fmt.Sprintf("%s: %v", what, err)) }
	if a, err := k.Get(ctx, "/version"); err == nil && a.Status == 200 {
		var v struct{ GitVersion string }
		_ = json.Unmarshal([]byte(a.Body), &v)
		inv.Kubernetes = v.GitVersion
	}
	if nodes, err := k.list(ctx, "", "v1", "nodes", false); err != nil {
		miss("nodes", err)
	} else {
		var nodeEnvs []string
		for _, n := range nodes {
			var st struct {
				Conditions  []struct{ Type, Status string } `json:"conditions"`
				Allocatable map[string]string               `json:"allocatable"`
				NodeInfo    struct {
					KubeletVersion  string `json:"kubeletVersion"`
					OperatingSystem string `json:"operatingSystem"`
					Architecture    string `json:"architecture"`
				} `json:"nodeInfo"`
			}
			var sp struct {
				Unschedulable bool `json:"unschedulable"`
			}
			_ = json.Unmarshal(n.Status, &st)
			_ = json.Unmarshal(n.Spec, &sp)
			x := Node{Name: n.Metadata.Name, CPU: st.Allocatable["cpu"], Memory: st.Allocatable["memory"], Kubelet: st.NodeInfo.KubeletVersion, OS: st.NodeInfo.OperatingSystem, Arch: st.NodeInfo.Architecture, Cordoned: sp.Unschedulable}
			for _, c := range st.Conditions {
				if c.Type == "Ready" {
					x.Ready = c.Status == "True"
				} else if c.Status == "True" && strings.HasSuffix(c.Type, "Pressure") {
					x.Pressure = append(x.Pressure, c.Type)
				}
			}
			nodeEnvs = append(nodeEnvs, envLabel(n.Metadata.Labels))
			for l := range n.Metadata.Labels {
				if r, ok := strings.CutPrefix(l, "node-role.kubernetes.io/"); ok && r != "" {
					x.Roles = append(x.Roles, r)
				}
			}
			sort.Strings(x.Roles)
			inv.Nodes = append(inv.Nodes, x)
		}
		inv.ClusterEnv = sameEnv(nodeEnvs)
	}
	if len(k.scope) > 0 {
		inv.Namespaces = slices.Clone(k.scope)
	} else if ns, err := k.list(ctx, "", "v1", "namespaces", false); err != nil {
		miss("namespaces", err)
	} else {
		for _, n := range ns {
			inv.Namespaces = append(inv.Namespaces, n.Metadata.Name)
			if e := envLabel(n.Metadata.Labels); e != "" {
				if inv.NamespaceEnv == nil {
					inv.NamespaceEnv = map[string]string{}
				}
				inv.NamespaceEnv[n.Metadata.Name] = e
			}
		}
	}
	for _, w := range []struct{ kind, plural string }{{"Deployment", "deployments"}, {"StatefulSet", "statefulsets"}, {"DaemonSet", "daemonsets"}} {
		items, err := k.list(ctx, "apps", "v1", w.plural, true)
		if err != nil {
			miss(w.plural, err)
			continue
		}
		for _, o := range items {
			if len(inv.Workloads) >= maxWorkloads {
				break
			}
			var sp struct {
				Replicas *int `json:"replicas"`
				Template struct {
					Spec struct {
						Containers []struct{ Image string } `json:"containers"`
					} `json:"spec"`
				} `json:"template"`
			}
			var st struct {
				ReadyReplicas          int `json:"readyReplicas"`
				NumberReady            int `json:"numberReady"`
				DesiredNumberScheduled int `json:"desiredNumberScheduled"`
			}
			_ = json.Unmarshal(o.Spec, &sp)
			_ = json.Unmarshal(o.Status, &st)
			x := Workload{Kind: w.kind, Namespace: o.Metadata.Namespace, Name: o.Metadata.Name, Ready: st.ReadyReplicas, Desired: 1, Images: []string{}}
			if sp.Replicas != nil {
				x.Desired = *sp.Replicas
			}
			if w.kind == "DaemonSet" {
				x.Ready, x.Desired = st.NumberReady, st.DesiredNumberScheduled
			}
			for _, c := range sp.Template.Spec.Containers {
				x.Images = append(x.Images, c.Image)
			}
			if a := o.Metadata.Labels["app.kubernetes.io/name"]; a != "" {
				x.App = a
			} else if a := o.Metadata.Labels["app"]; a != "" {
				x.App = a
			}
			inv.Workloads = append(inv.Workloads, x)
		}
	}
	if svcs, err := k.list(ctx, "", "v1", "services", true); err != nil {
		miss("services", err)
	} else {
		for _, s := range svcs {
			var sp struct {
				Type  string `json:"type"`
				Ports []struct {
					Port     int    `json:"port"`
					Protocol string `json:"protocol"`
				} `json:"ports"`
			}
			_ = json.Unmarshal(s.Spec, &sp)
			x := Service{Namespace: s.Metadata.Namespace, Name: s.Metadata.Name, Type: sp.Type, Ports: []string{}}
			for _, p := range sp.Ports {
				x.Ports = append(x.Ports, fmt.Sprintf("%d/%s", p.Port, p.Protocol))
			}
			inv.Services = append(inv.Services, x)
		}
	}
	if ings, err := k.list(ctx, "networking.k8s.io", "v1", "ingresses", true); err != nil {
		miss("ingresses", err)
	} else {
		for _, i := range ings {
			var sp struct {
				Rules []struct{ Host string } `json:"rules"`
			}
			_ = json.Unmarshal(i.Spec, &sp)
			x := Ingress{Namespace: i.Metadata.Namespace, Name: i.Metadata.Name, Hosts: []string{}}
			for _, r := range sp.Rules {
				if r.Host != "" {
					x.Hosts = append(x.Hosts, r.Host)
				}
			}
			inv.Ingresses = append(inv.Ingresses, x)
		}
	}
	if pods, err := k.list(ctx, "", "v1", "pods", true); err != nil {
		miss("pods", err)
	} else {
		for _, p := range pods {
			inv.Pods[p.Metadata.Namespace]++
			var st struct {
				Phase      string                          `json:"phase"`
				Reason     string                          `json:"reason"`
				Conditions []struct{ Type, Status string } `json:"conditions"`
				Containers []struct {
					RestartCount int `json:"restartCount"`
					State        struct {
						Waiting    *struct{ Reason string } `json:"waiting"`
						Terminated *struct{ Reason string } `json:"terminated"`
					} `json:"state"`
				} `json:"containerStatuses"`
			}
			var sp struct {
				NodeName string `json:"nodeName"`
			}
			_ = json.Unmarshal(p.Status, &st)
			_ = json.Unmarshal(p.Spec, &sp)
			if st.Phase == "Succeeded" {
				continue
			}
			ready := false
			for _, c := range st.Conditions {
				if c.Type == "Ready" {
					ready = c.Status == "True"
				}
			}
			if ready || len(inv.NotReady) >= maxNotReady {
				continue
			}
			x := PodState{Namespace: p.Metadata.Namespace, Name: p.Metadata.Name, Phase: st.Phase, Reason: st.Reason, Node: sp.NodeName}
			for _, c := range st.Containers {
				x.Restarts += c.RestartCount
				if x.Reason == "" && c.State.Waiting != nil {
					x.Reason = c.State.Waiting.Reason
				}
				if x.Reason == "" && c.State.Terminated != nil {
					x.Reason = c.State.Terminated.Reason
				}
			}
			inv.NotReady = append(inv.NotReady, x)
		}
	}
	sort.Slice(inv.Nodes, func(i, j int) bool { return inv.Nodes[i].Name < inv.Nodes[j].Name })
	sort.Strings(inv.Namespaces)
	sort.Slice(inv.Workloads, func(i, j int) bool {
		a, b := inv.Workloads[i], inv.Workloads[j]
		return a.Namespace+"/"+a.Kind+"/"+a.Name < b.Namespace+"/"+b.Kind+"/"+b.Name
	})
	sort.Slice(inv.Services, func(i, j int) bool {
		return inv.Services[i].Namespace+"/"+inv.Services[i].Name < inv.Services[j].Namespace+"/"+inv.Services[j].Name
	})
	sort.Slice(inv.Ingresses, func(i, j int) bool {
		return inv.Ingresses[i].Namespace+"/"+inv.Ingresses[i].Name < inv.Ingresses[j].Namespace+"/"+inv.Ingresses[j].Name
	})
	sort.Slice(inv.NotReady, func(i, j int) bool {
		return inv.NotReady[i].Namespace+"/"+inv.NotReady[i].Name < inv.NotReady[j].Namespace+"/"+inv.NotReady[j].Name
	})
	// the hash leaves out the time and the restart counts' noise of a crash loop stays in: a change is a change
	c := *inv
	c.At, c.Hash = 0, ""
	b, _ := json.Marshal(c)
	h := sha256.Sum256(b)
	inv.Hash = hex.EncodeToString(h[:8])
	return inv
}

// Events reads the events and returns those not sent before (seen holds uid → count + time).
func (k *Kube) Events(ctx context.Context, seen map[string]string, since time.Time) ([]Event, error) {
	items, err := k.list(ctx, "", "v1", "events", true)
	if err != nil {
		return nil, err
	}
	var out []Event
	now := map[string]bool{}
	for _, e := range items {
		at := e.LastTimestamp
		if at == "" {
			at = e.EventTime
		}
		if at == "" {
			at = e.Metadata.Created
		}
		mark := fmt.Sprintf("%d %s", e.Count, at)
		now[e.Metadata.UID] = true
		if seen[e.Metadata.UID] == mark {
			continue
		}
		seen[e.Metadata.UID] = mark
		if t, err := time.Parse(time.RFC3339, at); err == nil && t.Before(since) {
			continue
		}
		msg := Text(e.Message)
		if len(msg) > 300 {
			msg = msg[:300] + "…"
		}
		out = append(out, Event{UID: e.Metadata.UID, At: at, Type: e.Type, Reason: e.Reason, Kind: e.InvolvedObject.Kind, Namespace: e.InvolvedObject.Namespace, Name: e.InvolvedObject.Name, Message: msg, Count: e.Count})
	}
	for u := range seen { // events Kubernetes dropped leave the memory too
		if !now[u] {
			delete(seen, u)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].At > out[j].At })
	if len(out) > maxEvents {
		out = out[:maxEvents]
	}
	return out, nil
}

// envLabels are the labels that name an environment, in the order they are read.
var envLabels = []string{"env", "environment", "app.kubernetes.io/environment", "deployment.environment"}

// envLabel is the value of the first environment label an object has (lower case, at most 63 characters), or "".
func envLabel(labels map[string]string) string {
	for _, k := range envLabels {
		if v := strings.ToLower(strings.TrimSpace(labels[k])); v != "" {
			if len(v) > 63 {
				v = v[:63]
			}
			return v
		}
	}
	return ""
}

// sameEnv is the environment every node names alike, or "" when one has none or two differ.
func sameEnv(envs []string) string {
	if len(envs) == 0 || envs[0] == "" {
		return ""
	}
	for _, e := range envs[1:] {
		if e != envs[0] {
			return ""
		}
	}
	return envs[0]
}
