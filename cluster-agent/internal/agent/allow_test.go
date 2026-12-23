package agent

import (
	"errors"
	"strings"
	"testing"
)

func TestCheckAllows(t *testing.T) {
	ok := map[string]string{
		"/api/v1/pods":                                                      "/api/v1/pods?limit=500",
		"/api/v1/namespaces/shop/pods/web-1":                                "/api/v1/namespaces/shop/pods/web-1",
		"/api/v1/namespaces/shop/pods/web-1/log":                            "/api/v1/namespaces/shop/pods/web-1/log?limitBytes=262144&tailLines=100",
		"/api/v1/namespaces/shop/pods/web-1/log?tailLines=5":                "/api/v1/namespaces/shop/pods/web-1/log?limitBytes=262144&tailLines=5",
		"/apis/apps/v1/namespaces/shop/deployments?labelSelector=app%3Dweb": "/apis/apps/v1/namespaces/shop/deployments?labelSelector=app%3Dweb&limit=500",
		"/api/v1/nodes/node-1":                                              "/api/v1/nodes/node-1",
		"/api/v1/namespaces":                                                "/api/v1/namespaces?limit=500",
		"/api/v1/namespaces/shop":                                           "", // a namespace object: namespaces/<name> has 2 parts after the version
		"/apis/metrics.k8s.io/v1beta1/nodes":                                "/apis/metrics.k8s.io/v1beta1/nodes?limit=500",
		"/version":                                                          "/version",
		"/apis/finops.hypersurgery.dev/v1alpha1/costreports":                "/apis/finops.hypersurgery.dev/v1alpha1/costreports?limit=500",
		"/apis/ward.hypersurgery.dev/v1alpha1/securityfindings?limit=200":   "/apis/ward.hypersurgery.dev/v1alpha1/securityfindings?limit=200",
		"/apis/ward.hypersurgery.dev/v1alpha1/securityreports/cluster":      "/apis/ward.hypersurgery.dev/v1alpha1/securityreports/cluster",
	}
	for in, want := range ok {
		q, err := Check(in, nil)
		if err != nil {
			t.Errorf("%s: %v", in, err)
			continue
		}
		if want != "" && q.Path != want {
			t.Errorf("%s: sent %s, want %s", in, q.Path, want)
		}
	}
}

func TestCheckRefuses(t *testing.T) {
	bad := []string{
		"/api/v1/secrets",
		"/api/v1/namespaces/shop/secrets",
		"/api/v1/namespaces/shop/secrets/db",
		"/api/v1/namespaces/shop/serviceaccounts/default/token",
		"/api/v1/namespaces/shop/pods/web-1/exec",
		"/api/v1/namespaces/shop/pods/web-1/attach",
		"/api/v1/namespaces/shop/pods/web-1/portforward",
		"/api/v1/namespaces/shop/pods/web-1/proxy",
		"/api/v1/namespaces/shop/services/web/proxy",
		"/api/v1/nodes/node-1/proxy",
		"/api/v1/pods?watch=true",
		"/api/v1/namespaces/shop/pods/web-1/log?follow=true",
		"/api/v1/namespaces/shop/pods/web-1/log?tailLines=100000",
		"/api/v1/namespaces/shop/pods/web-1/log?limitBytes=999999999",
		"/api/v1/namespaces/shop/pods/web-1/log?sinceSeconds=999999",
		"/api/v1/pods?dryRun=All",
		"/apis/rbac.authorization.k8s.io/v1/clusterroles",
		"/apis/apps/v1/namespaces/shop/deployments/web/scale",
		"/apis/apps/v1/namespaces/shop/deployments/web/status",
		"/apis/apiextensions.k8s.io/v1/customresourcedefinitions",
		"/api/v1/namespaces/shop/pods/web-1/log?container=a&container=b",
		"/api/v1/../v1/secrets",
		"/api/v1/namespaces/shop//pods",
		"/api/v1/namespaces/shop/pods/",
		"/api/v1/namespaces/sh%6Fp/secrets",
		"https://evil.example/api/v1/pods",
		"//evil.example/api/v1/pods",
		"/api/v1/namespaces/Shop/pods",
		"/api/v1/pods/web-1",
		"/api/v1/namespaces/shop/nodes",
		"/apis/authentication.k8s.io/v1/tokenreviews",
		"/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
		"/openapi/v2",
		"/healthz",
		"/metrics",
	}
	for _, in := range bad {
		if q, err := Check(in, nil); err == nil {
			t.Errorf("%s: let through as %s", in, q.Path)
		} else if !errors.Is(err, ErrRefused) {
			t.Errorf("%s: not a refusal: %v", in, err)
		}
	}
}

func TestCheckScope(t *testing.T) {
	scope := []string{"shop"}
	if _, err := Check("/api/v1/namespaces/shop/pods", scope); err != nil {
		t.Fatal(err)
	}
	for _, in := range []string{"/api/v1/pods", "/api/v1/namespaces/kube-system/pods", "/api/v1/namespaces/kube-system", "/api/v1/events"} {
		if _, err := Check(in, scope); err == nil || !strings.Contains(err.Error(), "scope") && !strings.Contains(err.Error(), "name one") {
			t.Errorf("%s in scope shop: %v", in, err)
		}
	}
	if _, err := Check("/api/v1/nodes", scope); err != nil {
		t.Errorf("nodes are cluster-wide: %v", err)
	}
}

// The FinOps and Ward reports are read like every other kind: get and list, no namespace (cluster-scoped), no subresource.
func TestOperatorReportsReadOnly(t *testing.T) {
	for _, p := range []string{
		"/apis/finops.hypersurgery.dev/v1alpha1/namespaces/a/costreports",
		"/apis/ward.hypersurgery.dev/v1alpha1/securityfindings/x/status",
		"/apis/ward.hypersurgery.dev/v1alpha1/securityfindings?watch=true",
		"/apis/finops.hypersurgery.dev/v1alpha1/costreportsx",
		"/apis/finops.hypersurgery.dev/v1/costreports",
		"/apis/ward.hypersurgery.dev/v1alpha1/securitypolicies",
	} {
		if _, err := Check(p, nil); !errors.Is(err, ErrRefused) {
			t.Errorf("%s: let through", p)
		}
	}
	// cluster-scoped: a namespace scope of the agent does not hide them
	if _, err := Check("/apis/ward.hypersurgery.dev/v1alpha1/securityreports", []string{"shop"}); err != nil {
		t.Errorf("scoped agent refuses the cluster report: %v", err)
	}
}
