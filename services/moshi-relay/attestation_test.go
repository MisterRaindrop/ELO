package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

func upRegistration(f *v2Fixture, client, name, secret string) (map[string]any, string) {
	f.t.Helper()
	join := f.api("POST", "join-tokens", client, nil, 200)
	token := join["join_token"].(string)
	hash := hashToken(token)
	return map[string]any{
		"name": name, "space_id": join["space_id"], "join_token": token,
		"noise_pub_key": digest(name), "secret_hash": digest(secret),
		"meta": map[string]any{
			"ssh_user": "alice", "ssh_loopback_port": 2222,
			"ssh_host_keys": []string{"ssh-ed25519 AAAA"}, "auto_ssh_key_applied": true,
			"attest_token_hash": hash, "attest_mac": digest("mac"),
			"arch": "x86_64", "hostname": "example", "capabilities": []string{"ssh"},
		},
	}, "hosts/by-token/" + hash
}

func TestV2TicketDiscoveryAndReattestation(t *testing.T) {
	f := newV2Fixture(t, nil)
	b := f.api("POST", "clients/enroll", f.key, map[string]string{"noise_pub_key": digest("other")}, 200)
	other := b["client_token"].(string)
	missing := func(path, caller string) {
		t.Helper()
		if m := f.api("GET", path, caller, nil, 200); len(m) != 1 || m["found"] != false {
			t.Fatalf("unexpected disclosure: %v", m)
		}
	}
	req, path := upRegistration(f, f.token, "machine", "credential")
	f.api("GET", path, "", nil, 401)
	f.api("GET", path, f.key, nil, 401)
	missing(path, f.token)
	missing("hosts/by-token/"+digest("missing"), f.token)
	missing("hosts/by-token/invalid", f.token)
	res := f.api("POST", "hosts/register", "", req, 200)
	if res["space_id"] != req["space_id"] {
		t.Fatal(res)
	}
	f.id = res["host_id"].(string)
	missing(path, other)
	found := func(path, caller, user string, online bool, rev int) {
		t.Helper()
		m := f.api("GET", path, caller, nil, 200)
		host := m["host"].(map[string]any)
		meta := m["meta"].(map[string]any)
		if m["found"] != true || host["host_id"] != f.id || host["online"] != online ||
			meta["ssh_user"] != user || meta["attest_token_hash"] != strings.TrimPrefix(path, "hosts/by-token/") {
			t.Fatal(m)
		}
		var revision, count int
		check(t, f.h.v2.store.db.QueryRow("SELECT host_key_revision FROM hosts WHERE host_id=?", f.id).Scan(&revision))
		check(t, f.h.v2.store.db.QueryRow("SELECT count(*) FROM hosts").Scan(&count))
		if revision != rev || count != 2 {
			t.Fatalf("revision=%d hosts=%d", revision, count)
		}
	}
	found(path, f.token, "alice", false, 1)
	control := f.ws("/ws/v2/host/control?hostId="+f.id+"&bootInstanceId=up", "credential", 101)
	gen := readEvent(t, control, "hello_ack").Gen
	found(path, f.token, "alice", true, 1)
	next, nextPath := upRegistration(f, other, "machine", "wrong")
	f.api("POST", "hosts/register", "", next, 409)
	next["secret_hash"] = digest("credential")
	next["noise_pub_key"] = digest("wrong")
	f.api("POST", "hosts/register", "", next, 409)
	missing(nextPath, other)
	found(path, f.token, "alice", true, 1)
	next["noise_pub_key"] = req["noise_pub_key"]
	meta := next["meta"].(map[string]any)
	meta["ssh_user"] = "bob"
	meta["attest_mac"] = base64.RawURLEncoding.EncodeToString(make([]byte, 32))
	if got := f.api("POST", "hosts/register", "", next, 200); !reflect.DeepEqual(res, got) {
		t.Fatal(got)
	}
	// Replays, including the older receipt, cannot rewrite the latest metadata.
	meta["ssh_user"] = "changed"
	f.api("POST", "hosts/register", "", next, 200)
	f.api("POST", "hosts/register", "", req, 200)
	missing(path, f.token)
	missing(nextPath, f.token)
	found(nextPath, other, "bob", true, 2)
	roster, err := json.Marshal(f.api("GET", "hosts", f.token, nil, 200))
	check(t, err)
	if bytes.Contains(roster, []byte("attest")) || bytes.Contains(roster, []byte("ssh_user")) {
		t.Fatalf("metadata leaked to the roster: %s", roster)
	}
	pending := f.dial(101)
	if ev := readEvent(t, control, "dial_request"); ev.Gen != gen {
		t.Fatal("control connection changed")
	}
	pending.Close()
	f.api("DELETE", "hosts/"+f.id, f.token, nil, 204)
	missing(nextPath, other)
	f.api("POST", "hosts/register", "", next, 401)
	stale, _ := upRegistration(f, other, "machine", "credential")
	f.api("POST", "hosts/register", "", stale, 409)
}

func TestV2AttestPhaseOneAndAtomicConsumption(t *testing.T) {
	f := newV2Fixture(t, nil)
	f.control("live")
	req, path := upRegistration(f, f.token, "server", "secret")
	db := f.h.v2.store.db
	_, err := db.Exec("CREATE TRIGGER no_consume BEFORE UPDATE ON join_tokens BEGIN SELECT RAISE(ABORT,'stop'); END")
	check(t, err)
	f.api("POST", "hosts/register", "", req, 503)
	var unchanged int
	check(t, db.QueryRow("SELECT count(*) FROM hosts WHERE meta_json IS NULL AND attest_token_hash IS NULL AND host_key_revision IS NULL").Scan(&unchanged))
	if unchanged != 1 {
		t.Fatal("uncommitted metadata survived failed consumption")
	}
	_, err = db.Exec("DROP TRIGGER no_consume")
	check(t, err)
	if got := f.api("POST", "hosts/register", "", req, 200); got["host_id"] != f.id {
		t.Fatal(got)
	}
	if got := f.api("GET", path, f.token, nil, 200); got["found"] != true {
		t.Fatal(got)
	}
	legacy, path := upRegistration(f, f.token, "legacy", "legacy")
	delete(legacy, "meta")
	f.api("POST", "hosts/register", "", legacy, 200)
	if got := f.api("GET", path, f.token, nil, 200); got["found"] != true || got["meta"] != nil {
		t.Fatal(got)
	}
}

func TestV2RegistrationLimits(t *testing.T) {
	f := newV2Fixture(t, nil)
	req, _ := upRegistration(f, f.token, "new", "new")
	meta := req["meta"].(map[string]any)
	for field, bad := range map[string][]any{
		"ssh_user":             {true, "", "bad\nline", strings.Repeat("u", 129)},
		"ssh_loopback_port":    {0, -1, 65536, "22", 1.25},
		"ssh_host_keys":        {false, []any{true}, []string{"key\nkey"}, []string{strings.Repeat("k", 2049)}, []string{strings.Repeat("k", 2000), strings.Repeat("k", 2000)}},
		"auto_ssh_key_applied": {"yes", nil},
		"attest_token_hash":    {digest("wrong"), true},
		"attest_mac":           {"broken", 42},
		"arch":                 {1, strings.Repeat("a", 65)},
		"hostname":             {nil, strings.Repeat("n", 256)},
		"capabilities":         {nil, "ssh", []string{strings.Repeat("c", 65)}},
	} {
		before := meta[field]
		for _, value := range bad {
			meta[field] = value
			f.api("POST", "hosts/register", "", req, 400)
		}
		meta[field] = before
	}
	meta["unknown"] = true
	f.api("POST", "hosts/register", "", req, 400)
	delete(meta, "unknown")
	for _, bad := range []any{nil, "not an object", []any{}} {
		req["meta"] = bad
		f.api("POST", "hosts/register", "", req, 400)
	}
	req["meta"] = meta
	f.api("POST", "clients/enroll", f.key, req, 400)
	f.api("POST", "hosts/register", "", map[string]any{"extra": 1, "noise_pub_key": digest("key"), "secret_hash": digest("s")}, 400)
	// Fill exactly 4 KiB without hitting any individual field's limit.
	meta["ssh_host_keys"] = []string{strings.Repeat("a", 2048), ""}
	prefix, err := json.Marshal(meta)
	check(t, err)
	meta["ssh_host_keys"].([]string)[1] = strings.Repeat("b", 4097-len(prefix))
	f.api("POST", "hosts/register", "", req, 400)
	meta["ssh_host_keys"].([]string)[1] = strings.Repeat("b", 4096-len(prefix))
	data, err := json.Marshal(req)
	check(t, err)
	for _, tc := range []struct{ size, code int }{{12289, 400}, {12288, 200}} {
		body := append(data, bytes.Repeat([]byte(" "), tc.size-len(data))...)
		w := httptest.NewRecorder()
		f.h.ServeHTTP(w, httptest.NewRequest("POST", "/api/v2/hosts/register", bytes.NewReader(body)))
		if w.Code != tc.code {
			t.Fatalf("%d bytes: %d %s", tc.size, w.Code, w.Body.String())
		}
	}
}

func TestV2DiscoveryAfterTicketExpiry(t *testing.T) {
	f := newV2Fixture(t, nil)
	f.control("active")
	s := f.h.v2.store
	req, path := upRegistration(f, f.token, "server", "secret")
	f.api("POST", "hosts/register", "", req, 200)
	_, err := s.db.Exec("UPDATE join_tokens SET expires_at=0")
	check(t, err)
	check(t, s.collect(t.Context(), time.Now()))
	f.api("POST", "hosts/register", "", req, 401)
	if got := f.api("GET", path, f.token, nil, 200); got["found"] != true {
		t.Fatal("latest receipt lost", got)
	}
	next, _ := upRegistration(f, f.token, "server", "secret")
	f.api("POST", "hosts/register", "", next, 200)
	check(t, s.collect(t.Context(), time.Now()))
	var count int
	check(t, s.db.QueryRow("SELECT count(*) FROM join_tokens").Scan(&count))
	if count != 1 {
		t.Fatal("superseded receipt not collected")
	}
}
