package agent

import (
	"crypto/ed25519"
	"encoding/hex"
	"testing"
)

// The vector core's tests use too (packages/core/test/cluster-hub.test.ts): same seed, same text, same signature.
func TestCanonicalVector(t *testing.T) {
	seed, _ := hex.DecodeString("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
	k := ed25519.NewKeyFromSeed(seed)
	c := Canonical("POST", "poll", 1766221200000, "bm9uY2U", []byte("{}"))
	want := "dca1\nPOST\npoll\n1766221200000\nbm9uY2U\n44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
	if string(c) != want {
		t.Fatalf("canonical:\n%s\nwant\n%s", c, want)
	}
	sig := b64.EncodeToString(ed25519.Sign(k, c))
	t.Logf("signature %s", sig)
	if !ed25519.Verify(k.Public().(ed25519.PublicKey), c, ed25519.Sign(k, c)) {
		t.Fatal("does not verify")
	}
}

func TestCheckURL(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "10.43.0.1")
	for _, u := range []string{"https://dop.example.com", "https://dop.example.com/w/team", "http://127.0.0.1:8080"} {
		if err := CheckURL(u); err != nil {
			t.Errorf("%s: %v", u, err)
		}
	}
	for _, u := range []string{"http://dop.example.com", "https://10.43.0.1", "https://kubernetes.default.svc", "https://user:pw@dop.example.com", "ftp://x"} {
		if err := CheckURL(u); err == nil {
			t.Errorf("%s: allowed", u)
		}
	}
}
