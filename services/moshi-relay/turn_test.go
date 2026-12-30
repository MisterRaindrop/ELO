package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

const (
	turnEndpoint = "/v1/turn/credentials"
	turnEnv      = "MOSHI_RELAY_TEST_TURN_SECRET"
	turnBody     = `{"serverId":"a","sessionId":"one","deviceAlias":"privatePhone"}`
)

func enableTURN(t *testing.T, c *config) {
	t.Helper()
	t.Setenv(turnEnv, digest("test coturn secret"))
	c.TURN.Enabled = true
	c.TURN.URLs = []string{"turn:203.0.113.8:3478?transport=udp", "turns:turn.example.com:5349?transport=tcp"}
	c.TURN.Realm = "turn.example.com"
	c.TURN.SecretEnv = turnEnv
	check(t, c.validate())
}

func turnConfig(t *testing.T) *config {
	t.Helper()
	c := testConfig(t)
	enableTURN(t, c)
	return c
}

func requestTURN(h *hub, method, path, token, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func postTURN(t *testing.T, h *hub, server, session string, want int) turnResponse {
	t.Helper()
	body := fmt.Sprintf(`{"serverId":%q,"sessionId":%q,"deviceAlias":"privatePhone"}`, server, session)
	w := requestTURN(h, "POST", turnEndpoint, "secret-"+server, body)
	if w.Code != want || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("POST got %d, want %d with no-store", w.Code, want)
	}
	var result turnResponse
	if want == 200 {
		check(t, json.Unmarshal(w.Body.Bytes(), &result))
	} else if want == 429 && w.Header().Get("Retry-After") == "" {
		t.Fatal("missing Retry-After")
	}
	return result
}

func deleteTURN(t *testing.T, h *hub, server, session, token string, want int) {
	t.Helper()
	w := requestTURN(h, "DELETE", "/v1/turn/sessions/"+session+"?serverId="+server, token, "")
	if w.Code != want || want == 204 && w.Body.Len() != 0 {
		t.Fatalf("DELETE got %d, want %d", w.Code, want)
	}
}

func TestTURNConfig(t *testing.T) {
	c := turnConfig(t)
	if c.TURN.TTLSec != 600 || c.TURN.MaxActiveSessionsPerServer != 1 || c.TURN.RateLimitPerMin != 10 {
		t.Fatal("incorrect defaults")
	}
	for _, invalid := range []string{
		"", "short", strings.Repeat("x", 31), strings.Repeat("ab", 31), strings.Repeat("0", 64),
		"<REPLACE_WITH_256BIT_RANDOM_HEX>", "REPLACE_WITH_A_LONG_RANDOM_SHARED_SECRET",
		strings.Repeat("change-me-", 5), strings.Repeat("x", 32) + "\nsecond-line",
	} {
		t.Setenv(turnEnv, invalid)
		err := c.validate()
		if err == nil || len(c.TURN.secret) != 0 || invalid != "" && strings.Contains(err.Error(), invalid) {
			t.Fatal("invalid secret accepted, retained or leaked")
		}
	}
	t.Setenv(turnEnv, strings.Repeat("r", 32))
	check(t, c.validate())
	for _, modify := range []func(*turnSettings){
		func(v *turnSettings) { v.SecretEnv = "" },
		func(v *turnSettings) { v.SecretPath = "also-set" },
		func(v *turnSettings) { v.SecretEnv, v.SecretPath = "", "does-not-exist" },
		func(v *turnSettings) { v.URLs = nil },
		func(v *turnSettings) { v.URLs = []string{"https://turn.example.com"} },
		func(v *turnSettings) { v.URLs = []string{"turn:user:pw@turn.example.com"} },
		func(v *turnSettings) { v.URLs = []string{"turn:turn.example.com?secret=private"} },
		func(v *turnSettings) { v.Realm = "" },
		func(v *turnSettings) { v.MaxActiveSessionsPerServer = 2 },
		func(v *turnSettings) { v.TTLSec = 0 },
		func(v *turnSettings) { v.RateLimitPerMin = -1 },
	} {
		bad := c.TURN
		modify(&bad)
		if bad.validate() == nil {
			t.Fatal("accepted invalid TURN configuration")
		}
	}
}

func TestTURNAuthenticationAndInput(t *testing.T) {
	if w := requestTURN(newHub(testConfig(t)), "POST", turnEndpoint, "secret-a", turnBody); w.Code != 404 {
		t.Fatal("TURN enabled by default")
	}
	c := turnConfig(t)
	c.Limits.IPPerMinute = 3
	h := newHub(c)
	for _, tc := range []struct {
		token, body string
		want        int
	}{
		{"", "", 401},
		{"wrong", turnBody, 403},
		{"secret-a", strings.Replace(turnBody, `"a"`, `"unknown"`, 1), 403},
		{"secret-b", turnBody, 429},
		{"secret-a", turnBody + "{}", 400},
		{"secret-a", turnBody + strings.Repeat(" ", 4096), 400},
		{"secret-a", `{"serverId":"a","sessionId":"bad/id"}`, 400},
		{"secret-a", `{"serverId":"a","sessionId":"s","deviceId":"no"}`, 400},
		{"secret-a", `{"serverId":"a"}`, 400},
	} {
		w := requestTURN(h, "POST", turnEndpoint, tc.token, tc.body)
		if w.Code != tc.want {
			t.Fatalf("got status %d, want %d", w.Code, tc.want)
		}
	}
	if w := requestTURN(h, "GET", turnEndpoint, "secret-a", ""); w.Code != 405 {
		t.Fatal("allowed GET")
	}
	postTURN(t, h, "a", "one", 200)
}

func verifyTURN(t *testing.T, ice turnICEServer, expires int64, secret string) string {
	t.Helper()
	exp, suffix, ok := strings.Cut(ice.Username, ":")
	id, err := hex.DecodeString(suffix)
	if !ok || exp != strconv.FormatInt(expires, 10) || err != nil || len(id) != 32 {
		t.Fatal("expected timestamp and opaque pseudonym")
	}
	sign := hmac.New(sha1.New, []byte(secret))
	sign.Write([]byte(ice.Username))
	password, err := base64.StdEncoding.DecodeString(ice.Credential)
	if err != nil || !hmac.Equal(password, sign.Sum(nil)) {
		t.Fatal("invalid TURN REST HMAC")
	}
	return suffix
}

func TestTURNPairRenewalAndExpiry(t *testing.T) {
	c := turnConfig(t)
	c.TURN.TTLSec = 86400
	check(t, c.validate())
	h := newHub(c)
	synctest.Test(t, func(t *testing.T) {
		a := postTURN(t, h, "a", "one", 200)
		if a.TTLSec != 600 || a.ExpiresAt != time.Now().Unix()+600 || a.Realm != c.TURN.Realm ||
			!slices.Equal(a.Mac.URLs, c.TURN.URLs) || !slices.Equal(a.IPhone.URLs, c.TURN.URLs) {
			t.Fatal("incorrect TTL, realm or URLs")
		}
		key := os.Getenv(turnEnv)
		mac := verifyTURN(t, a.Mac, a.ExpiresAt, key)
		phone := verifyTURN(t, a.IPhone, a.ExpiresAt, key)
		if mac == phone || a.Mac.Credential == a.IPhone.Credential {
			t.Fatal("the two peers shared a credential")
		}
		b := postTURN(t, h, "b", "one", 200)
		if b.IPhone.Username == a.IPhone.Username || b.Mac.Username == a.Mac.Username {
			t.Fatal("pseudonym reused across servers")
		}
		time.Sleep(590 * time.Second)
		renew := postTURN(t, h, "a", "one", 200)
		if renew.ExpiresAt != a.ExpiresAt+590 || verifyTURN(t, renew.Mac, renew.ExpiresAt, key) != mac ||
			verifyTURN(t, renew.IPhone, renew.ExpiresAt, key) != phone {
			t.Fatal("renewal changed stable identities or failed to extend the slot")
		}
		time.Sleep(11 * time.Second)
		postTURN(t, h, "a", "two", 409)
		changed := strings.Replace(turnBody, "privatePhone", "anotherPhone", 1)
		if requestTURN(h, "POST", turnEndpoint, "secret-a", changed).Code != 409 {
			t.Fatal("alias change bypassed active session")
		}
		time.Sleep(589 * time.Second)
		next := postTURN(t, h, "a", "two", 200)
		if verifyTURN(t, next.IPhone, next.ExpiresAt, key) != phone {
			t.Fatal("session ID affected coturn user-quota")
		}
		deleteTURN(t, h, "a", "two", "secret-a", 204)
		w := requestTURN(h, "POST", turnEndpoint, "secret-a", changed)
		var other turnResponse
		check(t, json.Unmarshal(w.Body.Bytes(), &other))
		if w.Code != 200 || other.Mac.Username != next.Mac.Username ||
			verifyTURN(t, other.IPhone, other.ExpiresAt, key) == phone {
			t.Fatal("a different phone should change only the phone pseudonym")
		}
	})
}

func TestTURNReleaseAndRate(t *testing.T) {
	c := turnConfig(t)
	c.TURN.RateLimitPerMin = 3
	h := newHub(c)
	synctest.Test(t, func(t *testing.T) {
		postTURN(t, h, "a", "one", 200)
		deleteTURN(t, h, "a", "one", "", 401)
		deleteTURN(t, h, "a", "one", "secret-b", 403)
		deleteTURN(t, h, "b", "one", "secret-b", 204)
		postTURN(t, h, "a", "two", 409)
		postTURN(t, h, "a", "one", 200)
		postTURN(t, h, "a", "one", 429)
		deleteTURN(t, h, "a", "one", "secret-a", 204)
		postTURN(t, h, "a", "two", 429)
		postTURN(t, h, "b", "two", 200)
		time.Sleep(time.Minute)
		postTURN(t, h, "a", "two", 200)
		deleteTURN(t, h, "a", "one", "secret-a", 204)
		postTURN(t, h, "a", "three", 409)
		deleteTURN(t, h, "a", "two", "secret-a", 204)
		postTURN(t, h, "a", "three", 200)
	})
}

func TestTURNFileReload(t *testing.T) {
	dir := t.TempDir()
	path, keyPath := filepath.Join(dir, "relay.yaml"), filepath.Join(dir, "turn.key")
	yaml := fmt.Sprintf(`tls: {public_ips: ["192.0.2.1"]}
servers: [{server_id: a, server_secret_hash: "sha256:%s"}]
turn:
  enabled: true
  realm: turn.example.com
  urls: ["turn:203.0.113.8:3478"]
  secret_path: %q
  ttl_sec: 90
  max_active_sessions_per_server: 1
  rate_limit_per_min: 4
`, digest("secret-a"), keyPath)
	check(t, os.WriteFile(path, []byte(yaml), 0600))
	oldKey, newKey := digest("old"), digest("new")
	writeKey := func(key string) {
		t.Helper()
		check(t, os.WriteFile(keyPath, []byte(key+"\n"), 0600))
	}
	writeKey(oldKey)
	c, err := loadConfig(path)
	check(t, err)
	h := newHub(c)
	a := postTURN(t, h, "a", "one", 200)
	if a.TTLSec != 90 {
		t.Fatal("ignored configured TTL")
	}
	verifyTURN(t, a.Mac, a.ExpiresAt, oldKey)
	writeKey("<REPLACE_WITH_256BIT_RANDOM_HEX>")
	if _, err := loadConfig(path); err == nil || strings.Contains(err.Error(), "REPLACE") {
		t.Fatal("bad file secret accepted or disclosed")
	}
	a = postTURN(t, h, "a", "one", 200)
	verifyTURN(t, a.Mac, a.ExpiresAt, oldKey)
	writeKey(newKey)
	next, err := loadConfig(path)
	check(t, err)
	check(t, h.reload(next))
	postTURN(t, h, "a", "two", 409)
	a = postTURN(t, h, "a", "one", 200)
	verifyTURN(t, a.Mac, a.ExpiresAt, newKey)
	postTURN(t, h, "a", "one", 429)
}

func TestTURNShorterTTLDoesNotFreeSlotEarly(t *testing.T) {
	c := turnConfig(t)
	h := newHub(c)
	synctest.Test(t, func(t *testing.T) {
		postTURN(t, h, "a", "one", 200)
		next := *c
		next.TURN.TTLSec = 10
		check(t, h.reload(&next))
		renew := postTURN(t, h, "a", "one", 200)
		if renew.ExpiresAt != time.Now().Unix()+10 {
			t.Fatal("renewal ignored reduced TTL")
		}
		time.Sleep(11 * time.Second)
		postTURN(t, h, "a", "two", 409)
		time.Sleep(589 * time.Second)
		postTURN(t, h, "a", "two", 200)
	})
}

func TestTURNConcurrentSessionsAndReload(t *testing.T) {
	const attempts = 64
	c := turnConfig(t)
	c.TURN.RateLimitPerMin = attempts + 1
	h := newHub(c)
	next := *c
	t.Setenv(turnEnv, digest("rotated"))
	check(t, next.validate())
	var wg sync.WaitGroup
	start := make(chan struct{})
	winners := make(chan string, attempts)
	for i := range attempts {
		wg.Go(func() {
			<-start
			id := fmt.Sprintf("session%d", i)
			body := fmt.Sprintf(`{"serverId":"a","sessionId":%q}`, id)
			w := requestTURN(h, "POST", turnEndpoint, "secret-a", body)
			switch w.Code {
			case http.StatusOK:
				winners <- id
			case http.StatusConflict:
			default:
				t.Errorf("unexpected status %d", w.Code)
			}
		})
	}
	wg.Go(func() {
		<-start
		for range attempts {
			if err := h.reload(&next); err != nil {
				t.Error(err)
			}
			if err := h.reload(c); err != nil {
				t.Error(err)
			}
		}
	})
	close(start)
	wg.Wait()
	if len(winners) != 1 {
		t.Fatalf("granted %d concurrent sessions, want 1", len(winners))
	}
	deleteTURN(t, h, "a", <-winners, "secret-a", 204)
	postTURN(t, h, "a", "next", 200)
	postTURN(t, h, "a", "next", 429)
}

func TestTURNPrivacyWithUplink(t *testing.T) {
	logs := captureRelayLogs(t)
	f := newV2Fixture(t, func(c *config) { enableTURN(t, c) })
	w := requestTURN(f.h, "POST", turnEndpoint, "secret-a", turnBody)
	if w.Code != 200 {
		t.Fatalf("TURN with uplink returned %d", w.Code)
	}
	var pair turnResponse
	check(t, json.Unmarshal(w.Body.Bytes(), &pair))
	health := requestTURN(f.h, "GET", "/healthz", "", "")
	bad := requestTURN(f.h, "POST", turnEndpoint, pair.Mac.Credential, turnBody)
	conflict := requestTURN(f.h, "POST", turnEndpoint, "secret-a", strings.Replace(turnBody, "one", "two", 1))
	if health.Code != 200 || bad.Code != 403 || conflict.Code != 409 {
		t.Fatal("unexpected health or error status")
	}
	public := logs.String() + health.Body.String() + bad.Body.String() + conflict.Body.String()
	for _, secret := range []string{os.Getenv(turnEnv), "privatePhone", "secret-a"} {
		if strings.Contains(public+w.Body.String(), secret) {
			t.Fatal("private input leaked")
		}
	}
	for _, secret := range []string{pair.Mac.Username, pair.IPhone.Username, pair.Mac.Credential, pair.IPhone.Credential} {
		if secret == "" || strings.Contains(public, secret) {
			t.Fatal("missing or disclosed TURN credential")
		}
	}
}
