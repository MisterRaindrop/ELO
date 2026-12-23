package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

const rosterVector = `{
	"v":1,"space_id":"spc_demo","root_epoch":1,"version":4294967300,"issued_at":"2026-12-17T08:00:00Z",
	"devices":[
		{"client_id":"b","grant_id":"x","name":"iPhone 📱","device_type":"ios","client_pub":"b-key","allowed_targets":["core"],"mobile_scope":"read-only","host_scope":["\ue000","𐀀","z","z"]},
		{"client_id":"a","grant_id":"2","name":"Mac","device_type":"macos","client_pub":"a-key","ssh_pub":"\ufeff ssh-ed25519 key\t","allowed_targets":["ssh","core","ssh"],"mobile_scope":"full-control"},
		{"client_id":"a","grant_id":"1","name":"本机","device_type":"macos","client_pub":"a-key","allowed_targets":["ssh"],"mobile_scope":"terminal-only"}
	],
	"hosts":[
		{"host_id":"z","noise_pub_key":"k2","ssh_user":"user","ssh_loopback_port":22,"ssh_host_keys":[" b","a ","b","\t"],"host_key_revision":4294967297,"hostname":" gpu-2\n"},
		{"host_id":"a","noise_pub_key":"k1","ssh_user":"root","ssh_loopback_port":65535,"ssh_host_keys":[],"host_key_revision":2,"always_on":false}
	]
}`

// Only the two devices have the pairing secret. Use the wire fields the
// issuer receives to reconstruct buildOobPairProofInput in the tests.
func proofMAC(secret []byte, space, hash, id, typ, name, public, ssh string) string {
	b := signingInput("elo-uplink-pair-proof/v1\x00")
	for _, s := range []string{space, strings.ToLower(hash), id, typ, name, public, trimJS(ssh)} {
		b.lp(s)
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(b)
	return hex.EncodeToString(mac.Sum(nil))
}

func TestV2RosterTypeScriptVectors(t *testing.T) {
	// Expected digests generated with src/shared/uplink/roster.ts + node:crypto.
	var r deviceRoster
	check(t, json.Unmarshal([]byte(rosterVector), &r))
	input := r.signingInput()
	if got := digest(string(input)); got != "96d110d76ea7cd3f5005a1afc44b7bc5b0d9187e47362a134074c1b5cd780a8f" {
		t.Fatal("buildDeviceRosterSigningInput", got)
	}
	if !bytes.Equal(input, r.signingInput()) || r.Devices[0].ClientID != "b" || r.Hosts[0].ID != "z" {
		t.Fatal("canonicalization changed the supplied roster")
	}
	recovery := recoverOwnerInput("spc_demo", 1, strings.Repeat("d", 32), strings.Repeat("D", 44), "nonce-123")
	if got := digest(string(recovery)); got != "004873f8e774634a84e8f67fcef919903250dc3171b99f9694709e9d6c147eeb" {
		t.Fatal("buildOwnerRecoverSigningInput", got)
	}
	got := proofMAC(bytes.Repeat([]byte{0x11}, 16), "spc_demo", strings.Repeat("AB", 32), strings.Repeat("c", 32), "ios", "iPhone 16", strings.Repeat("C", 44), "   ")
	if got != "d4b9adbba038ad1cc363d633bf38409a55961c3946ca5e9071e8d70cbdc02e49" {
		t.Fatal("buildOobPairProofInput", got)
	}
	r.Version = 1 << 53
	if r.signingInput() != nil {
		t.Fatal("accepted a version outside Number.isSafeInteger")
	}
}

// Send real HTTP requests over the same buffered socket pairs as the WS
// channels, so framing, request limits and response serialization are tested.
func (f *v2Fixture) wire(method, path, token string, body any, status int) map[string]any {
	f.t.Helper()
	data, err := json.Marshal(body)
	check(f.t, err)
	req, err := http.NewRequest(method, "http://127.0.0.1:8443/api/v2/"+path, bytes.NewReader(data))
	check(f.t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Transport: &http.Transport{DialContext: f.dialer.NetDialContext, DisableKeepAlives: true}, Timeout: 5 * time.Second}
	res, err := client.Do(req)
	check(f.t, err)
	defer res.Body.Close()
	result, err := io.ReadAll(res.Body)
	check(f.t, err)
	if res.StatusCode != status || res.Header.Get("Cache-Control") != "no-store" {
		f.t.Fatalf("%s %s got %d %s, want %d", method, path, res.StatusCode, result, status)
	}
	var parsed map[string]any
	check(f.t, json.Unmarshal(result, &parsed))
	return parsed
}

func ownerKey(t *testing.T) (string, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	check(t, err)
	return base64.StdEncoding.EncodeToString(pub), priv
}

func testPublic(name string) string {
	key := sha256.Sum256([]byte(name))
	return base64.StdEncoding.EncodeToString(key[:])
}

func anchorRequest(pub string) map[string]any {
	return map[string]any{"owner_pub": pub, "root_epoch": 1}
}

func signedDocument(t *testing.T, priv ed25519.PrivateKey, space string, version uint64) map[string]any {
	t.Helper()
	var doc map[string]any
	check(t, json.Unmarshal([]byte(rosterVector), &doc))
	doc["space_id"], doc["version"] = space, float64(version)
	doc["future"] = map[string]any{"flags": []any{"flag"}}
	doc["devices"].([]any)[0].(map[string]any)["future_device"] = true
	doc["hosts"].([]any)[0].(map[string]any)["future_host"] = "test"
	b, err := json.Marshal(doc)
	check(t, err)
	var r deviceRoster
	check(t, json.Unmarshal(b, &r))
	return map[string]any{
		"roster": doc, "owner_pub": base64.StdEncoding.EncodeToString(priv.Public().(ed25519.PublicKey)),
		"signature": base64.StdEncoding.EncodeToString(ed25519.Sign(priv, r.signingInput())),
	}
}

func TestV2OwnerAndRosterRequireCanonicalBase64(t *testing.T) {
	f := newV2Fixture(t, nil)
	// This key's standard encoding contains both '+' and '/'.
	priv := ed25519.NewKeyFromSeed(bytes.Repeat([]byte{2}, ed25519.SeedSize))
	doc := signedDocument(t, priv, f.h.v2.store.space, 1)
	pub := doc["owner_pub"].(string)
	alternatives := func(raw string) []string {
		b, err := base64.StdEncoding.DecodeString(raw)
		check(t, err)
		bad := []string{
			base64.RawStdEncoding.EncodeToString(b),
			base64.RawURLEncoding.EncodeToString(b),
			raw + "\n",
		}
		if url := base64.URLEncoding.EncodeToString(b); url != raw {
			bad = append(bad, url)
		}
		return bad
	}
	for _, bad := range alternatives(pub) {
		f.wire("POST", "space/owner-anchor", f.token, anchorRequest(bad), 400)
	}
	f.wire("POST", "space/owner-anchor", f.token, anchorRequest(pub), 200)
	for _, field := range []string{"owner_pub", "signature"} {
		original := doc[field].(string)
		for _, bad := range alternatives(original) {
			doc[field] = bad
			f.wire("PUT", "space/roster", f.token, doc, 400)
		}
		doc[field] = original
	}
	f.wire("PUT", "space/roster", f.token, doc, 200)
}

func TestV2OwnerAnchorAndRecovery(t *testing.T) {
	f := newV2Fixture(t, nil)
	space := f.h.v2.store.space
	pub, priv := ownerKey(t)
	other, _ := ownerKey(t)
	anchor := anchorRequest(pub)
	for _, token := range []string{f.token, "secret"} {
		if got := f.wire("GET", "space/owner", token, nil, 200); !reflect.DeepEqual(got, map[string]any{"anchored": false, "roster_version": float64(0)}) {
			t.Fatal(got)
		}
		if got := f.wire("GET", "space/roster", token, nil, 200); !reflect.DeepEqual(got, map[string]any{"found": false}) {
			t.Fatal(got)
		}
	}
	for _, path := range []string{"space/owner", "space/roster"} {
		f.api("GET", path, f.key, nil, 401)
	}
	f.api("POST", "space/owner-anchor", "secret", anchor, 401)
	f.api("POST", "space/owner-anchor", f.token, anchorRequest(digest("hex")), 400)
	f.api("POST", "space/owner-anchor", f.token, anchorRequest("dG9vIHNob3J0"), 400)
	f.api("POST", "space/owner-anchor", f.token, map[string]any{"root_epoch": 2, "owner_pub": pub}, 400)
	f.api("POST", "client-enroll-tokens", f.token, map[string]string{"device_type": "ios"}, 403)
	want := map[string]any{"anchored": true, "owner_pub": pub, "root_epoch": float64(1), "owner_client_id": f.client, "roster_version": float64(0)}
	for range 2 {
		if got := f.wire("POST", "space/owner-anchor", f.token, anchor, 200); !reflect.DeepEqual(got, want) {
			t.Fatal(got)
		}
	}
	f.api("POST", "space/owner-anchor", f.token, anchorRequest(other), 409)
	if got := f.wire("GET", "space/owner", "secret", nil, 200); !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
	replacement := testPublic("replacement")
	newMac := f.api("POST", "clients/enroll", f.key, map[string]string{"name": "Mac", "noise_pub_key": replacement}, 200)
	id, token := newMac["client_id"].(string), newMac["client_token"].(string)
	f.api("POST", "space/owner-anchor", token, anchor, 409)
	f.api("PUT", "space/roster", f.token, signedDocument(t, priv, space, 1), 200)
	pending := f.api("POST", "client-enroll-tokens", f.token, map[string]string{"device_type": "macos"}, 200)
	sign := func(id, key, nonce string) map[string]any {
		sig := ed25519.Sign(priv, recoverOwnerInput(space, 1, id, key, nonce))
		return map[string]any{"nonce": nonce, "root_epoch": 1, "signature": base64.StdEncoding.EncodeToString(sig)}
	}
	recover := sign(id, replacement, "nonce")
	f.api("POST", "space/recover-owner", "secret", recover, 401)
	f.api("POST", "space/recover-owner", f.token, recover, 400)
	f.api("POST", "space/recover-owner", token, sign(id, replacement, ""), 400)
	f.api("POST", "space/recover-owner", token, sign(id, pub, "nonce"), 400)
	f.api("POST", "space/recover-owner", token, sign(f.client, replacement, "nonce"), 400)
	recover["root_epoch"] = 2
	f.api("POST", "space/recover-owner", token, recover, 400)
	recover["root_epoch"] = 1
	sig := recover["signature"].(string)
	recover["signature"] = strings.TrimRight(sig, "=")
	f.api("POST", "space/recover-owner", token, recover, 400)
	recover["signature"] = sig
	want["previous_owner_client_id"], want["owner_client_id"], want["roster_version"] = f.client, id, float64(1)
	if got := f.wire("POST", "space/recover-owner", token, recover, 200); !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
	f.api("POST", "space/recover-owner", token, recover, 409)
	f.api("POST", "space/owner-anchor", f.token, anchor, 409)
	f.api("POST", "client-enroll-tokens", f.token, map[string]string{"device_type": "ios"}, 403)
	f.api("POST", "clients/enroll-with-token", pending["enroll_token"].(string), pairRequest{Space: space, Public: testPublic("next"), Type: "macos", Name: "next", MAC: digest("mac")}, 401)
	doc := signedDocument(t, priv, space, 2)
	f.api("PUT", "space/roster", f.token, doc, 403)
	f.api("PUT", "space/roster", token, doc, 200)
	f.api("DELETE", "clients/"+f.client, token, nil, 204)
	f.api("POST", "space/recover-owner", f.token, sign(f.client, testPublic("mac"), "next"), 401)
	f.api("GET", "space/owner", f.token, nil, 401)
	f.api("DELETE", "hosts/"+f.id, token, nil, 204)
	f.api("GET", "space/roster", "secret", nil, 401)
	f.api("GET", "space/owner", "secret", nil, 401)

	cfg := f.h.cfg
	check(t, f.h.shutdown(context.Background()))
	restarted := startV2(t, cfg, f.key, nil)
	restarted.api("POST", "space/recover-owner", token, recover, 409)
	if got := restarted.wire("GET", "space/roster", token, nil, 200); !reflect.DeepEqual(got["signed_roster"], doc) {
		t.Fatal("lost signed roster after restart", got)
	}
}

func TestV2RosterPublication(t *testing.T) {
	f := newV2Fixture(t, nil)
	space := f.h.v2.store.space
	pub, priv := ownerKey(t)
	f.api("POST", "space/owner-anchor", f.token, anchorRequest(pub), 200)
	second := f.api("POST", "clients/enroll", f.key, map[string]string{"noise_pub_key": testPublic("other")}, 200)["client_token"].(string)
	firstHost, _ := f.control("boot1")
	f.id = f.register("other host")
	otherHost, _ := f.control("boot2")
	firstClient := f.ws("/ws/v2/client/events", f.token, 101)
	secondClient := f.ws("/ws/v2/client/events", second, 101)
	snap := eventV2(t, firstClient, "hosts_snapshot")
	eventV2(t, secondClient, "hosts_snapshot")
	checkPush := func(version int) {
		t.Helper()
		for _, ws := range []*websocket.Conn{firstHost, otherHost, firstClient, secondClient} {
			check(t, ws.SetReadDeadline(time.Now().Add(3*time.Second)))
			var event map[string]any
			check(t, ws.ReadJSON(&event))
			if !reflect.DeepEqual(event, map[string]any{"type": "roster_updated", "version": float64(version), "root_epoch": float64(1)}) {
				t.Fatalf("unexpected notification %v", event)
			}
		}
	}
	put := func(doc any, status int) map[string]any {
		t.Helper()
		return f.wire("PUT", "space/roster", f.token, doc, status)
	}
	doc := signedDocument(t, priv, space, 1)
	f.wire("PUT", "space/roster", second, doc, 403)
	f.api("PUT", "space/roster", "secret", doc, 401)
	other, wrong := ownerKey(t)
	for field, value := range map[string]any{"owner_pub": other, "signature": "bad", "extra": true} {
		bad := signedDocument(t, priv, space, 1)
		bad[field] = value
		put(bad, 400)
	}
	bad := signedDocument(t, wrong, space, 1)
	bad["owner_pub"] = pub
	put(bad, 400)
	for field, value := range map[string]any{"v": 2, "root_epoch": 2, "space_id": "other", "issued_at": "tampered", "devices": nil, "hosts": nil} {
		bad := signedDocument(t, priv, space, 1)
		bad["roster"].(map[string]any)[field] = value
		put(bad, 400)
	}
	large := signedDocument(t, priv, space, 1)
	large["roster"].(map[string]any)["future"] = strings.Repeat("x", rosterLimit)
	put(large, 413)
	conflict := func(version uint64, current int) {
		t.Helper()
		got := put(signedDocument(t, priv, space, version), 409)
		if !reflect.DeepEqual(got, map[string]any{"error": "roster_version_conflict", "current_version": float64(current)}) {
			t.Fatal(got)
		}
	}
	conflict(2, 0)
	// A suppressed write must never acknowledge or broadcast a new version.
	db := f.h.v2.store.db
	_, err := db.Exec("CREATE TRIGGER block_roster BEFORE UPDATE OF roster_version ON spaces BEGIN SELECT RAISE(IGNORE); END")
	check(t, err)
	put(doc, 503)
	_, err = db.Exec("DROP TRIGGER block_roster")
	check(t, err)
	if got := f.wire("GET", "space/roster", "secret", nil, 200); got["found"] != false {
		t.Fatal(got)
	}
	if got := put(doc, 200); !reflect.DeepEqual(got, map[string]any{"ok": true, "version": float64(1), "root_epoch": float64(1)}) {
		t.Fatal(got)
	}
	checkPush(1)
	if got := f.wire("GET", "space/owner", second, nil, 200); got["roster_version"] != float64(1) {
		t.Fatal("stale roster version", got)
	}
	for _, token := range []string{f.token, second, "secret"} {
		got := f.wire("GET", "space/roster", token, nil, 200)
		if got["found"] != true || !reflect.DeepEqual(got["signed_roster"], doc) {
			t.Fatal("lost extension fields or changed submitted order", got)
		}
	}
	if got := f.wire("POST", "space/owner-anchor", f.token, anchorRequest(pub), 200); got["roster_version"] != float64(1) {
		t.Fatal("idempotent anchor reset version", got)
	}
	conflict(1, 1)
	conflict(3, 1)
	raceRequests(t, f, "PUT", "space/roster", f.token, signedDocument(t, priv, space, 2), 409)
	checkPush(2)
	put(signedDocument(t, priv, space, 3), 200)
	checkPush(3)
	f.api("DELETE", "hosts/"+f.id, f.token, nil, 204)
	if ev := eventV2(t, firstClient, "host_revoked"); ev.SnapshotSeq != snap.SnapshotSeq+1 {
		t.Fatal("roster notifications disturbed presence sequence", ev)
	}
}

// Use the actual HTTP transport for simultaneous CAS and single-use races.
func raceRequests(t *testing.T, f *v2Fixture, method, path, token string, body any, loser int) {
	t.Helper()
	data, err := json.Marshal(body)
	check(t, err)
	client := http.Client{Transport: &http.Transport{DialContext: f.dialer.NetDialContext, DisableKeepAlives: true}, Timeout: 8 * time.Second}
	status := make(chan int, 8)
	var wg sync.WaitGroup
	for range cap(status) {
		wg.Go(func() {
			req, err := http.NewRequest(method, "http://127.0.0.1:8443/api/v2/"+path, bytes.NewReader(data))
			if err != nil {
				t.Error(err)
				return
			}
			req.Header.Set("Authorization", "Bearer "+token)
			res, err := client.Do(req)
			if err != nil {
				t.Error(err)
				return
			}
			res.Body.Close()
			status <- res.StatusCode
		})
	}
	wg.Wait()
	close(status)
	var wins int
	for code := range status {
		switch code {
		case 200:
			wins++
		case loser:
		default:
			t.Fatalf("unexpected status %d", code)
		}
	}
	if wins != 1 {
		t.Fatalf("%d successful calls, want one", wins)
	}
}

func TestV2OOBPairing(t *testing.T) {
	f := newV2Fixture(t, nil)
	s := f.h.v2.store
	pub, _ := ownerKey(t)
	f.wire("POST", "space/owner-anchor", f.token, anchorRequest(pub), 200)
	other := f.api("POST", "clients/enroll", f.key, map[string]string{"noise_pub_key": testPublic("other")}, 200)["client_token"].(string)
	mint := map[string]any{"device_type": "macos", "device_name": "laptop", "allowed_targets": []string{"core", "ssh"}, "mobile_scope": "full-control", "ttl_seconds": 10000}
	f.api("POST", "client-enroll-tokens", other, mint, 403)
	f.api("POST", "client-enroll-tokens", "secret", mint, 401)
	f.api("POST", "client-enroll-tokens", f.token, map[string]string{"device_type": "other"}, 400)
	issued := f.wire("POST", "client-enroll-tokens", f.token, mint, 200)
	token, hash := issued["enroll_token"].(string), issued["token_hash"].(string)
	if _, ok := parseHash(token); !ok || len(token) != 64 || hash != digest(token) || issued["space_id"] != s.space {
		t.Fatal("invalid enrollment ticket")
	}
	var name, targets, scope, created, expires string
	check(t, s.db.QueryRow(`SELECT device_name,allowed_targets_json,mobile_scope,created_at,expires_at FROM client_enroll_tokens
		WHERE token_hash=? AND issuer_client_id=? AND consumed_at IS NULL`, hash, f.client).Scan(&name, &targets, &scope, &created, &expires))
	start, err := time.Parse(time.RFC3339Nano, created)
	check(t, err)
	end, err := time.Parse(time.RFC3339Nano, expires)
	check(t, err)
	if name != "laptop" || targets != `["core","ssh"]` || scope != "full-control" || issued["expires_at"] != expires || end.Sub(start) != 600*time.Second {
		t.Fatal("invalid ticket metadata or TTL")
	}
	path := "pairing/" + hash
	miss := func(token string) {
		t.Helper()
		if got := f.wire("GET", path, token, nil, 200); !reflect.DeepEqual(got, map[string]any{"found": false}) {
			t.Fatal("proof disclosed", got)
		}
	}
	miss(f.token)
	f.api("GET", path, "secret", nil, 401)
	f.api("GET", path, token, nil, 401)
	const enroll = "clients/enroll-with-token"
	secret := bytes.Repeat([]byte{0x25}, 16)
	req := pairRequest{Space: s.space, Public: testPublic("laptop"), Type: "macos", Name: "Laptop 💻", SSH: " ssh-ed25519 key "}
	req.MAC = proofMAC(secret, s.space, hash, "", req.Type, req.Name, req.Public, req.SSH)
	for _, invalid := range []string{f.key, f.token, "secret", hash, randomHex(32)} {
		f.api("POST", enroll, invalid, req, 401)
	}
	bad := req
	bad.Space = "wrong"
	f.api("POST", enroll, token, bad, 401)
	bad = req
	bad.Type = "ios"
	f.api("POST", enroll, token, bad, 401)
	bad = req
	bad.MAC = strings.Repeat("G", 64)
	f.api("POST", enroll, token, bad, 400)
	bad = req
	bad.Public = "bad"
	f.api("POST", enroll, token, bad, 400)
	bad.Public = testPublic("mac")
	f.api("POST", enroll, token, bad, 409)
	miss(f.token)
	res := f.wire("POST", enroll, token, req, 200)
	newID, newToken := res["client_id"].(string), res["client_token"].(string)
	if newID == f.client || newToken == f.token || newToken == token || res["space_id"] != s.space || res["owner_pub"] != pub || res["root_epoch"] != float64(1) {
		t.Fatal("invalid paired device response")
	}
	if id, err := s.client(t.Context(), newToken); err != nil || id != newID {
		t.Fatal("independent client token invalid", err)
	}
	var storedPub string
	check(t, s.db.QueryRow("SELECT noise_pub_key FROM clients WHERE client_id=? AND token_hash=?", newID, digest(newToken)).Scan(&storedPub))
	if storedPub != req.Public {
		t.Fatal(storedPub)
	}
	f.wire("POST", enroll, token, req, 401)
	f.api("POST", "client-enroll-tokens", newToken, mint, 403)
	miss(newToken)
	miss(other)
	proof := f.wire("GET", path, f.token, nil, 200)
	when := proof["enrolled_at"].(string)
	_, err = time.Parse(time.RFC3339Nano, when)
	check(t, err)
	if !reflect.DeepEqual(proof, map[string]any{"found": true, "client_id": newID, "device_name": req.Name, "device_type": req.Type, "client_pub": req.Public, "ssh_pub": "ssh-ed25519 key", "proof_mac": req.MAC, "enrolled_at": when}) {
		t.Fatal(proof)
	}
	want := proofMAC(secret, s.space, hash, "", proof["device_type"].(string), proof["device_name"].(string), proof["client_pub"].(string), proof["ssh_pub"].(string))
	if proof["proof_mac"] != want {
		t.Fatal("issuer cannot verify proof")
	}
	check(t, s.collect(t.Context(), time.Now().Add(time.Hour)))
	if got := f.wire("GET", path, f.token, nil, 200); !reflect.DeepEqual(got, proof) {
		t.Fatal("cleanup lost proof", got)
	}
}

func TestV2OOBExpiryRollbackAndConcurrency(t *testing.T) {
	f := newV2Fixture(t, nil)
	s := f.h.v2.store
	pub, _ := ownerKey(t)
	f.api("POST", "space/owner-anchor", f.token, anchorRequest(pub), 200)
	const enroll = "clients/enroll-with-token"
	mint := func(ttl int) string {
		t.Helper()
		body := map[string]any{"device_type": "ios"}
		if ttl > 0 {
			body["ttl_seconds"] = ttl
		}
		res := f.wire("POST", "client-enroll-tokens", f.token, body, 200)
		end, err := time.Parse(time.RFC3339Nano, res["expires_at"].(string))
		check(t, err)
		if ttl == 0 {
			ttl = 600
		}
		if left := time.Until(end); left > time.Duration(ttl)*time.Second || left < time.Duration(ttl-2)*time.Second {
			t.Fatal("incorrect TTL", left)
		}
		return res["enroll_token"].(string)
	}
	req := pairRequest{Space: s.space, Type: "ios", Name: "Phone", Public: testPublic("phone"), MAC: digest("proof")}
	expired := mint(30)
	_, err := s.db.Exec("UPDATE client_enroll_tokens SET expires_at=? WHERE token_hash=?", time.Now().UTC().Add(-time.Second).Format(time.RFC3339Nano), digest(expired))
	check(t, err)
	f.api("POST", enroll, expired, req, 401)
	token := mint(0)
	_, err = s.db.Exec("CREATE TRIGGER block_proof BEFORE INSERT ON pairing_proofs BEGIN SELECT RAISE(ABORT,'stop'); END")
	check(t, err)
	f.api("POST", enroll, token, req, 503)
	_, err = s.db.Exec("DROP TRIGGER block_proof")
	check(t, err)
	raceRequests(t, f, "POST", enroll, token, req, 401)
	var count int
	check(t, s.db.QueryRow(`SELECT count(*) FROM pairing_proofs p JOIN client_enroll_tokens t ON t.token_hash=p.token_hash
		JOIN clients c ON p.client_id=c.client_id WHERE t.consumed_at=p.enrolled_at AND c.noise_pub_key=?`, req.Public).Scan(&count))
	if count != 1 {
		t.Fatal("non-atomic ticket consumption", count)
	}
	proof := f.api("GET", "pairing/"+digest(token), f.token, nil, 200)
	if proof["found"] != true || proof["device_type"] != "ios" || proof["ssh_pub"] != "" {
		t.Fatal(proof)
	}
	unused := mint(0)
	check(t, s.lockdown(0, json.NewEncoder(io.Discard)))
	f.api("POST", "client-enroll-tokens", f.token, map[string]string{"device_type": "ios"}, 403)
	_, err = s.db.Exec("UPDATE spaces SET enrollment_paused=0")
	check(t, err)
	req.Public = testPublic("fresh phone")
	f.api("POST", enroll, unused, req, 401)
}
