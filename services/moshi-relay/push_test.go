package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const (
	pushPath  = "clients/self/push-token"
	wakePath  = "hosts/push-wake"
	testTopic = "com.example.elo"
)

func testAPNSKey(t *testing.T, curve elliptic.Curve) (apnsSettings, *ecdsa.PublicKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(curve, rand.Reader)
	check(t, err)
	der, err := x509.MarshalPKCS8PrivateKey(key)
	check(t, err)
	path := filepath.Join(t.TempDir(), "AuthKey.p8")
	check(t, os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0600))
	return apnsSettings{KeyPath: path, KeyID: "ABC1234567", TeamID: "TEAM123456", Topics: []string{testTopic}}, &key.PublicKey
}

func verifyAPNSJWT(t *testing.T, pub *ecdsa.PublicKey, jwt string, issued int64) {
	t.Helper()
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatal("invalid JWT structure")
	}
	decode := func(part string) []byte {
		b, err := base64.RawURLEncoding.Strict().DecodeString(part)
		check(t, err)
		return b
	}
	var header, claims map[string]any
	check(t, json.Unmarshal(decode(parts[0]), &header))
	check(t, json.Unmarshal(decode(parts[1]), &claims))
	if !reflect.DeepEqual(header, map[string]any{"alg": "ES256", "kid": "ABC1234567"}) ||
		!reflect.DeepEqual(claims, map[string]any{"iss": "TEAM123456", "iat": float64(issued)}) {
		t.Fatalf("unexpected JWT header or claims: %v %v", header, claims)
	}
	hash := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	sig := decode(parts[2])
	if len(sig) != 64 || !ecdsa.Verify(pub, hash[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("invalid ES256 signature")
	}
}

func TestAPNSProviderToken(t *testing.T) {
	cfg, pub := testAPNSKey(t, elliptic.P256())
	a, err := newAPNSSender(cfg)
	check(t, err)
	now := time.Unix(1700000000, 0)
	first, err := a.providerToken(now)
	check(t, err)
	verifyAPNSJWT(t, pub, first, now.Unix())
	cached, err := a.providerToken(now.Add(44 * time.Minute))
	check(t, err)
	if cached != first {
		t.Fatal("provider token not cached")
	}
	later := now.Add(45 * time.Minute)
	fresh, err := a.providerToken(later)
	check(t, err)
	verifyAPNSJWT(t, pub, fresh, later.Unix())
	bad, _ := testAPNSKey(t, elliptic.P384())
	if sender, err := newAPNSSender(bad); sender != nil || err == nil {
		t.Fatal("accepted wrong key curve")
	}
	check(t, os.WriteFile(cfg.KeyPath, []byte("bad key"), 0600))
	f := newV2Fixture(t, func(c *config) { c.APNS = cfg })
	if f.api("GET", "/healthz", "", nil, 200)["apns_configured"] != false {
		t.Fatal("bad key advertised as loaded")
	}
}

func TestAPNSConfig(t *testing.T) {
	for _, k := range []string{"KEY_PATH", "KEY_ID", "TEAM_ID", "TOPICS", "ENDPOINT"} {
		t.Setenv("MOSHI_APNS_"+k, "")
	}
	c, path := v2Config(t)
	if c.APNS.ProductionEndpoint != "https://api.push.apple.com" || c.APNS.SandboxEndpoint != "https://api.sandbox.push.apple.com" {
		t.Fatal("incorrect default endpoints")
	}
	t.Setenv("MOSHI_APNS_KEY_PATH", "from-env.p8")
	t.Setenv("MOSHI_APNS_KEY_ID", "ENV1234567")
	t.Setenv("MOSHI_APNS_TEAM_ID", "ENV7654321")
	t.Setenv("MOSHI_APNS_TOPICS", "com.example.one, com.example.two\tcom.example.three")
	t.Setenv("MOSHI_APNS_ENDPOINT", "https://test.invalid")
	c, err := loadConfig(path)
	check(t, err)
	if c.APNS.KeyPath != "from-env.p8" || c.APNS.KeyID != "ENV1234567" || c.APNS.TeamID != "ENV7654321" ||
		!reflect.DeepEqual(c.APNS.Topics, []string{"com.example.one", "com.example.two", "com.example.three"}) ||
		c.APNS.ProductionEndpoint != "https://test.invalid" || c.APNS.SandboxEndpoint != "https://test.invalid" {
		t.Fatal("missing environment defaults")
	}
	base, err := os.ReadFile(path)
	check(t, err)
	check(t, os.WriteFile(path, append(base, []byte(`
apns:
  key_path: yaml.p8
  key_id: ABC1234567
  team_id: TEAM123456
  topics: [com.example.elo]
  production_endpoint: https://production.invalid
  sandbox_endpoint: https://sandbox.invalid
`)...), 0600))
	c, err = loadConfig(path)
	check(t, err)
	want := apnsSettings{KeyPath: "yaml.p8", KeyID: "ABC1234567", TeamID: "TEAM123456",
		Topics: []string{testTopic}, ProductionEndpoint: "https://production.invalid", SandboxEndpoint: "https://sandbox.invalid"}
	if !reflect.DeepEqual(c.APNS, want) {
		t.Fatal("YAML did not take precedence")
	}
	c.APNS.SandboxEndpoint = "http://test.invalid"
	if c.validate() == nil {
		t.Fatal("accepted non-TLS endpoint")
	}
}

func pushRaw(t *testing.T, f *v2Fixture, method, path, token, raw string, want int) {
	t.Helper()
	r := httptest.NewRequest(method, "/api/v2/"+path, strings.NewReader(raw))
	r.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, r)
	if rec.Code != want {
		t.Fatalf("%s %s got %d %s, want %d", method, path, rec.Code, rec.Body.String(), want)
	}
}

func checkPushToken(t *testing.T, f *v2Fixture, id, want string) {
	t.Helper()
	var device string
	check(t, f.h.v2.store.db.QueryRow(`SELECT coalesce((SELECT device_token FROM client_push_tokens WHERE client_id=? AND space_id=?),'')`,
		id, f.h.v2.store.space).Scan(&device))
	if device != want {
		t.Fatal("unexpected stored device token")
	}
}

func TestV2PushToken(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.APNS = apnsSettings{Topics: []string{testTopic}} })
	device := digest("phone")
	p := pushRegistration{device, testTopic, "sandbox"}
	f.api("PUT", pushPath, "secret", p, 401)
	f.api("DELETE", pushPath, f.key, nil, 401)
	for _, bad := range []pushRegistration{
		{device[:63], testTopic, "sandbox"}, {strings.Repeat("0", 257), testTopic, "production"},
		{strings.ToUpper(device), testTopic, "sandbox"}, {device + "g", testTopic, "production"},
		{device, "com.example.other", "sandbox"}, {device, testTopic, "development"},
	} {
		f.api("PUT", pushPath, f.token, bad, 400)
	}
	raw := fmt.Sprintf(`{"device_token":%q,"topic":%q,"environment":"sandbox"}`, device, testTopic)
	pushRaw(t, f, "PUT", pushPath, f.token, raw[:len(raw)-1]+`,"client_id":"other"}`, 400)
	pushRaw(t, f, "PUT", pushPath, f.token, raw+strings.Repeat(" ", 4097-len(raw)), 413)
	got := f.api("PUT", pushPath, f.token, p, 200)
	if !reflect.DeepEqual(got, map[string]any{"client_id": f.client, "environment": "sandbox", "ok": true}) {
		t.Fatal(got)
	}
	checkPushToken(t, f, f.client, device)
	p.DeviceToken, p.Environment = strings.Repeat("a", 256), "production"
	f.api("PUT", pushPath, f.token, p, 200)
	checkPushToken(t, f, f.client, p.DeviceToken)
	for range 2 {
		if f.api("DELETE", pushPath, f.token, nil, 204) != nil {
			t.Fatal("DELETE returned a body")
		}
	}
	checkPushToken(t, f, f.client, "")
	f.api("PUT", pushPath, f.token, p, 200)
	// Force the final revocation step to fail after the DELETE. Both writes
	// must roll back, so the client can retry with its original credential.
	db := f.h.v2.store.db
	_, err := db.Exec("CREATE TRIGGER stop BEFORE UPDATE OF revoked_at ON clients BEGIN SELECT RAISE(ABORT,'stop'); END")
	check(t, err)
	f.api("DELETE", "clients/"+f.client, f.token, nil, 503)
	checkPushToken(t, f, f.client, p.DeviceToken)
	_, err = db.Exec("DROP TRIGGER stop")
	check(t, err)
	f.api("DELETE", "clients/"+f.client, f.token, nil, 204)
	checkPushToken(t, f, f.client, "")
	f.api("PUT", pushPath, f.token, p, 401)
	f.api("DELETE", pushPath, f.token, nil, 401)
}

func TestV2PushWakeValidationAndLimits(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.APNS = apnsSettings{} })
	body := map[string]string{"event": "agent_completed"}
	for _, bad := range []string{"", f.key, f.token, "secret"} { // host is still staging
		f.api("POST", wakePath, bad, body, 401)
	}
	s := f.h.v2.store
	_, err := s.activate(t.Context(), f.id, "secret")
	check(t, err)
	for _, raw := range []string{
		`{}`, `null`, `{"event":"run a command"}`, `{"event":"agent_error","prompt":"text"}`,
		`{"event":"agent_completed","aps":{"alert":"text"}}`, `{"event":"agent_error","host_id":"other"}`,
		`{"event":"bad","event":"approval_needed"}`, `{"EVENT":"agent_error"}`,
		`{"event":"agent_error"} {"code":1}`, `{"event":"agent_error","target_client_ids":null}`,
		`{"event":"agent_error","target_client_ids":["terminal output"]}`, `{"event":"agent_error","target_client_ids":[1]}`,
	} {
		pushRaw(t, f, "POST", wakePath, "secret", raw, 400)
	}
	raw := `{"event":"agent_error"}`
	pushRaw(t, f, "POST", wakePath, "secret", raw+strings.Repeat(" ", 4097-len(raw)), 413)
	pushRaw(t, f, "POST", wakePath, "secret", raw+strings.Repeat(" ", 4096-len(raw)), 200)
	for range 5 {
		got := f.api("POST", wakePath, "secret", body, 200)
		if !reflect.DeepEqual(got, map[string]any{"ok": true, "apns_configured": false, "attempted": float64(0), "delivered": float64(0)}) {
			t.Fatal(got)
		}
	}
	f.api("POST", wakePath, "secret", body, 429)
	join, _, err := s.issueJoin(t.Context(), f.client)
	check(t, err)
	other, err := s.register(t.Context(), join, "second", "other", digest("other"))
	check(t, err)
	_, err = s.activate(t.Context(), other, "other")
	check(t, err)
	f.api("POST", wakePath, "other", body, 200)
	clone := f.register("shared-secret")
	_, err = s.activate(t.Context(), clone, "secret")
	check(t, err)
	f.api("POST", wakePath, "secret", body, 401)
	f.api("DELETE", "hosts/"+f.id, f.token, nil, 204)
	f.api("POST", wakePath, "secret", body, 401)
	f.api("DELETE", "hosts/"+other, f.token, nil, 204)
	f.api("POST", wakePath, "other", body, 401)
	now := time.Unix(1700000000, 0)
	for range 6 {
		if !f.h.v2.allowPush("clock", now) {
			t.Fatal("rejected initial burst")
		}
	}
	if f.h.v2.allowPush("clock", now.Add(4*time.Second)) || !f.h.v2.allowPush("clock", now.Add(5*time.Second)) || f.h.v2.allowPush("clock", now.Add(5*time.Second)) {
		t.Fatal("unexpected refill rate")
	}
}

// Serve real HTTP/2 over TLS on the same socket-pair transport as the v2
// fixtures. This exercises certificate verification and ALPN without opening
// a loopback TCP listener or ever dialing Apple.
func pushFixture(t *testing.T, handler http.HandlerFunc) (*v2Fixture, *ecdsa.PublicKey) {
	t.Helper()
	cfg, pub := testAPNSKey(t, elliptic.P256())
	cfg.ProductionEndpoint = "https://127.0.0.1:8443"
	cfg.SandboxEndpoint = "https://127.0.0.1:8444/"
	ln := newLocalListener()
	cert, _, err := relayTLS(&config{TLS: tlsSettings{CertDir: t.TempDir(), PublicIPs: []string{"127.0.0.1"}}}, false)
	check(t, err)
	cert.NextProtos = []string{"h2"}
	server := &http.Server{Handler: handler, TLSConfig: cert}
	go func() {
		if err := server.ServeTLS(ln, "", ""); err != http.ErrServerClosed {
			t.Errorf("mock APNs: %v", err)
		}
	}()
	t.Cleanup(func() { check(t, server.Close()) })
	f := newV2Fixture(t, func(c *config) { c.APNS = cfg })
	if f.api("GET", "/healthz", "", nil, 200)["apns_configured"] != true {
		t.Fatal("missing APNs support")
	}
	roots := x509.NewCertPool()
	roots.AddCert(cert.Certificates[0].Leaf)
	tr := f.h.v2.apns.client.Transport.(*http.Transport)
	tr.TLSClientConfig = &tls.Config{RootCAs: roots}
	tr.DialContext = ln.dial
	_, err = f.h.v2.store.activate(t.Context(), f.id, "secret")
	check(t, err)
	return f, pub
}

func addPushClient(t *testing.T, f *v2Fixture, name, env string) string {
	t.Helper()
	c := f.api("POST", "clients/enroll", f.key, map[string]string{"name": name, "noise_pub_key": digest(name)}, 200)
	f.api("PUT", pushPath, c["client_token"].(string), pushRegistration{digest(name), testTopic, env}, 200)
	return c["client_id"].(string)
}

func checkWakeCounts(t *testing.T, got map[string]any, attempted, delivered, pruned int) {
	t.Helper()
	want := map[string]any{"ok": true, "apns_configured": true, "attempted": float64(attempted), "delivered": float64(delivered), "pruned": float64(pruned)}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestV2PushWakeHTTP2(t *testing.T) {
	type request struct {
		host, path string
		headers    http.Header
		body       map[string]any
	}
	seen := make(chan request, 16)
	f, pub := pushFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.ProtoMajor != 2 || r.TLS == nil || r.TLS.NegotiatedProtocol != "h2" {
			t.Error("expected HTTP/2 POST over TLS")
		}
		data, err := io.ReadAll(r.Body)
		var payload map[string]any
		if err != nil || json.Unmarshal(data, &payload) != nil {
			t.Error("invalid APNs JSON")
		}
		seen <- request{r.Host, r.RequestURI, r.Header.Clone(), payload}
		w.WriteHeader(200)
	})
	s := f.h.v2.store
	prod := addPushClient(t, f, "prod", "production")
	sandbox := addPushClient(t, f, "dev", "sandbox")
	revoked := addPushClient(t, f, "revoked", "sandbox")
	// Leave a stale token behind to exercise the independent membership filter.
	_, err := s.db.Exec("UPDATE clients SET revoked_at=1 WHERE client_id=?", revoked)
	check(t, err)
	checkWakeCounts(t, f.api("POST", wakePath, "secret", wakeRequest{"agent_error", []string{}}, 200), 0, 0, 0)
	f.api("POST", wakePath, "secret", map[string]string{"event": "agent_completed", "body": "secret"}, 400)
	for _, tc := range []struct{ event, body, id, name, addr string }{
		{"approval_needed", "An agent needs your approval.", prod, "prod", "127.0.0.1:8443"},
		{"agent_completed", "An agent has finished.", sandbox, "dev", "127.0.0.1:8444"},
		{"agent_error", "An agent encountered an error.", prod, "prod", "127.0.0.1:8443"},
	} {
		got := f.api("POST", wakePath, "secret", wakeRequest{tc.event, []string{tc.id, tc.id, revoked, "missing"}}, 200)
		checkWakeCounts(t, got, 1, 1, 0)
		req := <-seen
		if req.host != tc.addr || req.path != "/3/device/"+digest(tc.name) {
			t.Fatalf("wrong APNs route: %s %s", req.host, req.path)
		}
		for k, v := range map[string]string{
			"Content-Type": "application/json", "apns-topic": testTopic, "apns-push-type": "alert",
			"apns-priority": "10", "apns-collapse-id": "elo-uplink-" + f.id + "-" + tc.event,
		} {
			if !reflect.DeepEqual(req.headers.Values(k), []string{v}) {
				t.Errorf("wrong header %s: %v", k, req.headers.Values(k))
			}
		}
		jwt, ok := strings.CutPrefix(req.headers.Get("Authorization"), "bearer ")
		if !ok {
			t.Fatal("missing bearer JWT")
		}
		verifyAPNSJWT(t, pub, jwt, f.h.v2.apns.issued.Unix())
		want := map[string]any{
			"aps":        map[string]any{"alert": map[string]any{"title": "ELO", "body": tc.body}, "sound": "default"},
			"elo_uplink": map[string]any{"space_id": s.space, "host_id": f.id, "event": tc.event},
		}
		if !reflect.DeepEqual(req.body, want) {
			t.Fatalf("unexpected APNs payload: %v", req.body)
		}
	}
	checkWakeCounts(t, f.api("POST", wakePath, "secret", map[string]string{"event": "agent_error"}, 200), 2, 2, 0)
	if len(seen) != 2 {
		t.Fatal("unexpected delivery count")
	}
}

func TestV2PushPruning(t *testing.T) {
	f, _ := pushFixture(t, func(w http.ResponseWriter, r *http.Request) {
		switch strings.TrimPrefix(r.URL.Path, "/3/device/") {
		case digest("gone"):
			w.WriteHeader(410)
		case digest("bad"):
			http.Error(w, `{"reason":"BadDeviceToken"}`, 400)
		case digest("unregistered"):
			http.Error(w, `{"reason":"Unregistered"}`, 400)
		case digest("topic"):
			http.Error(w, `{"reason":"BadTopic"}`, 400)
		case digest("unavailable"):
			http.Error(w, `{"reason":"Unregistered"}`, 503)
		case digest("ok"):
			w.WriteHeader(200)
		default:
			t.Error("unexpected device")
		}
	})
	ids := map[string]string{}
	for _, name := range []string{"gone", "bad", "unregistered", "topic", "unavailable", "ok"} {
		ids[name] = addPushClient(t, f, name, "sandbox")
	}
	body := map[string]string{"event": "agent_completed"}
	checkWakeCounts(t, f.api("POST", wakePath, "secret", body, 200), 6, 1, 3)
	for name, id := range ids {
		want := digest(name)
		if name == "gone" || name == "bad" || name == "unregistered" {
			want = ""
		}
		checkPushToken(t, f, id, want)
	}
	checkWakeCounts(t, f.api("POST", wakePath, "secret", body, 200), 3, 1, 0)
}

func TestV2PushStaleResponse(t *testing.T) {
	received := make(chan struct{})
	resume := make(chan struct{})
	f, _ := pushFixture(t, func(w http.ResponseWriter, r *http.Request) {
		close(received)
		select {
		case <-resume:
		case <-r.Context().Done():
		}
		w.WriteHeader(410)
	})
	f.api("PUT", pushPath, f.token, pushRegistration{digest("old"), testTopic, "sandbox"}, 200)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		r := httptest.NewRequest("POST", "/api/v2/"+wakePath, strings.NewReader(`{"event":"agent_error"}`))
		r.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		f.h.ServeHTTP(rec, r)
		done <- rec
	}()
	select {
	case <-received:
	case <-time.After(3 * time.Second):
		t.Fatal("APNs request never arrived")
	}
	f.api("PUT", pushPath, f.token, pushRegistration{digest("new"), testTopic, "production"}, 200)
	close(resume)
	rec := <-done
	var got map[string]any
	check(t, json.Unmarshal(rec.Body.Bytes(), &got))
	checkWakeCounts(t, got, 1, 0, 0)
	checkPushToken(t, f, f.client, digest("new"))
}

func TestV2PushRevokedDuringRegistration(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.APNS = apnsSettings{} })
	body, writer := io.Pipe()
	defer body.Close()
	defer writer.Close()
	r := httptest.NewRequest("PUT", "/api/v2/"+pushPath, body)
	r.Header.Set("Authorization", "Bearer "+f.token)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.h.ServeHTTP(w, r)
	}()
	// The request has authenticated, but hasn't finished reading the JSON.
	_, err := io.WriteString(writer, " ")
	check(t, err)
	f.api("DELETE", "clients/"+f.client, f.token, nil, 204)
	check(t, json.NewEncoder(writer).Encode(pushRegistration{digest("late"), testTopic, "sandbox"}))
	check(t, writer.Close())
	<-done
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
	checkPushToken(t, f, f.client, "")
}

func TestV2PushBoundedDelivery(t *testing.T) {
	started := make(chan struct{}, 12)
	f, _ := pushFixture(t, func(w http.ResponseWriter, r *http.Request) {
		started <- struct{}{}
		<-r.Context().Done()
	})
	for i := range cap(started) {
		addPushClient(t, f, fmt.Sprintf("phone-%d", i), "production")
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	r := httptest.NewRequestWithContext(ctx, "POST", "/api/v2/"+wakePath, strings.NewReader(`{"event":"agent_error"}`))
	r.Header.Set("Authorization", "Bearer secret")
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.h.ServeHTTP(w, r)
	}()
	deadline := time.After(3 * time.Second)
	for range 8 {
		select {
		case <-started:
		case <-deadline:
			t.Fatal("delivery workers did not start")
		}
	}
	cancel()
	select {
	case <-done:
	case <-deadline:
		t.Fatal("delivery ignored cancellation")
	}
	var got map[string]any
	check(t, json.Unmarshal(w.Body.Bytes(), &got))
	checkWakeCounts(t, got, 8, 0, 0)
	if len(started) != 0 || len(f.h.v2.apns.slots) != 0 {
		t.Fatal("exceeded delivery limit or leaked a slot")
	}
}

func TestV2PushSlowSandboxLeavesTimeForProduction(t *testing.T) {
	f, _ := pushFixture(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Host == "127.0.0.1:8444" {
			<-r.Context().Done()
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	u := f.h.v2
	var targets []pushTarget
	for i := range cap(u.apns.slots) {
		targets = append(targets, pushTarget{pushRegistration: pushRegistration{
			digest(fmt.Sprintf("slow-%d", i)), testTopic, "sandbox",
		}})
	}
	targets = append(targets, pushTarget{pushRegistration: pushRegistration{
		digest("fast"), testTopic, "production",
	}})
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	attempted, delivered, pruned := u.deliverWake(ctx, f.id, "agent_error", targets)
	if attempted != len(targets) || delivered != 1 || pruned != 0 || len(u.apns.slots) != 0 {
		t.Fatalf("attempted=%d delivered=%d pruned=%d held=%d", attempted, delivered, pruned, len(u.apns.slots))
	}
}

func TestPushHostAuthenticationUsesHistoryIndex(t *testing.T) {
	f := newV2Fixture(t, nil)
	var node, parent, unused int
	var plan string
	check(t, f.h.v2.store.db.QueryRow(`EXPLAIN QUERY PLAN SELECT min(host_id) FROM hosts WHERE space_id=?
        AND secret_hash=? HAVING count(*)=1 AND count(*) FILTER (WHERE status='active' AND revoked_at IS NULL)=1`,
		f.h.v2.store.space, hashToken("secret")).Scan(&node, &parent, &unused, &plan))
	if !strings.Contains(plan, "hosts_by_space_secret") || !strings.Contains(plan, "secret_hash=?") {
		t.Fatal(plan)
	}
}
