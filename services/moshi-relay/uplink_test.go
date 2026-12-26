package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"github.com/gorilla/websocket"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Exercise real HTTP/1.1 upgrade, WS framing and optionally TLS on buffered
// socket pairs. A fixed peer address models many machines behind one NAT.
type localListener struct {
	incoming chan net.Conn
	done     chan struct{}
	once     sync.Once
}

func newLocalListener() *localListener {
	return &localListener{incoming: make(chan net.Conn), done: make(chan struct{})}
}
func (l *localListener) Addr() net.Addr { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 8443} }
func (l *localListener) Close() error   { l.once.Do(func() { close(l.done) }); return nil }
func (l *localListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.incoming:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}
func (l *localListener) dial(ctx context.Context, _, _ string) (net.Conn, error) {
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		return nil, err
	}
	files := [2]*os.File{os.NewFile(uintptr(fds[0]), "server"), os.NewFile(uintptr(fds[1]), "client")}
	defer files[0].Close()
	defer files[1].Close()
	server, err := net.FileConn(files[0])
	if err != nil {
		return nil, err
	}
	client, err := net.FileConn(files[1])
	if err != nil {
		server.Close()
		return nil, err
	}
	select {
	case l.incoming <- addressedConn{server, l.Addr()}:
		return client, nil
	case <-ctx.Done():
		err = ctx.Err()
	case <-l.done:
		err = net.ErrClosed
	}
	server.Close()
	client.Close()
	return nil, err
}

type v2Fixture struct {
	t                      *testing.T
	h                      *hub
	url                    string
	dialer                 websocket.Dialer
	key, token, client, id string
}

func startV2(t *testing.T, cfg *config, key string, tune func(*hub)) *v2Fixture {
	t.Helper()
	raw := newLocalListener()
	ln, err := wrapListener(cfg, raw)
	check(t, err)
	h := newHub(cfg)
	if tune != nil {
		tune(h)
	}
	f := &v2Fixture{t: t, h: h, url: "ws://127.0.0.1:8443", key: key, dialer: websocket.Dialer{NetDialContext: raw.dial, HandshakeTimeout: 4 * time.Second}}
	if tlsListener, ok := ln.(*handshakeListener); ok {
		h.tcp = tlsListener.Listener.(*limitListener)
		roots := x509.NewCertPool()
		cert, err := os.ReadFile(filepath.Join(cfg.TLS.CertDir, "relay-cert.pem"))
		check(t, err)
		if !roots.AppendCertsFromPEM(cert) {
			t.Fatal("missing certificate")
		}
		f.dialer.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS13}
		f.url = "wss://127.0.0.1:8443"
	} else {
		h.tcp = ln.(*limitListener)
	}
	server := &http.Server{Handler: h}
	go server.Serve(ln)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
		defer cancel()
		check(t, h.shutdown(ctx))
		check(t, server.Close())
		if len(h.v2.pairs) != 0 || h.global.used != 0 {
			t.Errorf("leaked %d tunnels / %d bytes", len(h.v2.pairs), h.global.used)
		}
	})
	return f
}

func newV2Fixture(t *testing.T, tune func(*config)) *v2Fixture {
	t.Helper()
	cfg, _ := v2Config(t)
	if tune != nil {
		tune(cfg)
	}
	_, key, err := initSpace(cfg.Uplink, "test")
	check(t, err)
	f := startV2(t, cfg, key, nil)
	m := f.api("POST", "clients/enroll", key, map[string]string{"name": "mac", "noise_pub_key": digest("mac")}, 200)
	f.token, f.client = m["client_token"].(string), m["client_id"].(string)
	f.id = f.register("server")
	return f
}

func (f *v2Fixture) api(method, path, token string, body any, status int) map[string]any {
	f.t.Helper()
	data, err := json.Marshal(body)
	check(f.t, err)
	if !strings.HasPrefix(path, "/") {
		path = "/api/v2/" + path
	}
	r := httptest.NewRequest(method, path, bytes.NewReader(data))
	r.Header.Set("Authorization", "Bearer "+token)
	rec := httptest.NewRecorder()
	f.h.ServeHTTP(rec, r)
	if rec.Code != status || (status == 429 || status == 503) && rec.Header().Get("Retry-After") == "" {
		f.t.Fatalf("%s %s got %d %s", method, path, rec.Code, rec.Body.String())
	}
	var m map[string]any
	if rec.Body.Len() > 0 {
		check(f.t, json.Unmarshal(rec.Body.Bytes(), &m))
	}
	return m
}

func (f *v2Fixture) register(name string) string {
	f.t.Helper()
	j := f.api("POST", "join-tokens", f.token, nil, 200)
	data := map[string]any{"join_token": j["join_token"], "name": name, "noise_pub_key": digest(name), "secret_hash": digest("secret")}
	m := f.api("POST", "hosts/register", "", data, 200)
	return m["host_id"].(string)
}

func (f *v2Fixture) ws(path, token string, status int) *websocket.Conn {
	f.t.Helper()
	ws, res, err := f.dialer.Dial(f.url+path, http.Header{"Authorization": {"Bearer " + token}})
	if res == nil || res.StatusCode != status || (err == nil) != (status == 101) {
		f.t.Fatalf("%s: got %v %v want %d", path, res, err, status)
	}
	if status == 429 || status == 503 {
		if res.Header.Get("Retry-After") == "" {
			f.t.Fatal("missing Retry-After")
		}
	}
	if ws == nil {
		res.Body.Close()
	} else {
		f.t.Cleanup(func() { ws.Close() })
	}
	return ws
}
func (f *v2Fixture) control(boot string) (*websocket.Conn, uint64) {
	f.t.Helper()
	c := f.ws("/ws/v2/host/control?hostId="+f.id+"&bootInstanceId="+boot, "secret", 101)
	gen := readEvent(f.t, c, "hello_ack").Gen
	if gen == 0 {
		f.t.Fatal("missing generation")
	}
	return c, gen
}
func (f *v2Fixture) dial(status int) *websocket.Conn {
	return f.ws("/ws/v2/dial?hostId="+f.id, f.token, status)
}
func (f *v2Fixture) accept(event controlEvent, status int) *websocket.Conn {
	return f.ws(fmt.Sprintf("/ws/v2/accept?hostId=%s&controlGen=%d&connectionId=%s", f.id, event.Gen, event.ID), "secret", status)
}
func (f *v2Fixture) pair(control *websocket.Conn) (*websocket.Conn, *websocket.Conn) {
	client := f.dial(101)
	return client, f.accept(readEvent(f.t, control, "dial_request"), 101)
}

type v2Event struct {
	Type        string
	SnapshotSeq uint64
	Hosts       []hostInfo
	Host        hostInfo
	HostID      string
}

func eventV2(t *testing.T, ws *websocket.Conn, kind string) v2Event {
	t.Helper()
	var ev v2Event
	check(t, ws.SetReadDeadline(time.Now().Add(3*time.Second)))
	check(t, ws.ReadJSON(&ev))
	if ev.Type != kind || ev.SnapshotSeq == 0 {
		t.Fatalf("expected %s got %+v", kind, ev)
	}
	return ev
}

func TestV2APIEventsRevocation(t *testing.T) {
	f := newV2Fixture(t, nil)
	f.api("GET", "/healthz", "", nil, 200)
	f.api("GET", "hosts", "bad", nil, 401)
	f.api("POST", "clients/enroll", f.key, map[string]string{"noise_pub_key": digest("mac")}, 409)
	f.api("POST", "clients/enroll", f.key, map[string]string{"noise_pub_key": "invalid"}, 400)
	f.api("POST", "hosts/register", "", map[string]string{"host_secret": "secret"}, 400)
	f.api("POST", "hosts/register", "", map[string]string{"noise_pub_key": digest("host"), "secret_hash": "bad"}, 400)
	j := f.api("POST", "join-tokens", f.token, nil, 200)
	req := map[string]any{"join_token": j["join_token"], "noise_pub_key": digest("second"), "secret_hash": digest("s")}
	original := f.api("POST", "hosts/register", "", req, 200)
	if original["host_id"] != f.api("POST", "hosts/register", "", req, 200)["host_id"] {
		t.Fatal("retry returned another host")
	}
	req["noise_pub_key"] = digest("third")
	f.api("POST", "hosts/register", "", req, 409)
	for _, path := range []string{"clients", "hosts"} {
		m := f.api("GET", path, f.token, nil, 200)
		b, _ := json.Marshal(m)
		if strings.Contains(string(b), "hash") || strings.Contains(string(b), "token") {
			t.Fatal("credential in listing")
		}
	}
	f.dial(503)
	events := f.ws("/ws/v2/client/events", f.token, 101)
	snapshot := eventV2(t, events, "hosts_snapshot")
	if len(snapshot.Hosts) != 2 || snapshot.Hosts[0].Status != "staging" {
		t.Fatal(snapshot)
	}
	control, gen := f.control("A")
	online := eventV2(t, events, "host_online")
	if !online.Host.Online || online.Host.Activated == nil || online.SnapshotSeq != snapshot.SnapshotSeq+1 {
		t.Fatal(online)
	}
	events.Close()
	events = f.ws("/ws/v2/client/events", f.token, 101)
	again := eventV2(t, events, "hosts_snapshot")
	if again.SnapshotSeq <= online.SnapshotSeq {
		t.Fatal("sequence reset")
	}
	pending := f.dial(101)
	stale := readEvent(t, control, "dial_request")
	control2, nextGen := f.control("A")
	if nextGen <= gen {
		t.Fatal("generation not incremented")
	}
	assertClose(t, control, 1012)
	assertClose(t, pending, 1012)
	f.accept(stale, 404)
	eventV2(t, events, "host_online")
	control2.Close()
	eventV2(t, events, "host_offline")
	control, _ = f.control("B")
	eventV2(t, events, "host_online")
	client, host := f.pair(control)
	f.api("DELETE", "hosts/"+f.id, f.token, nil, 204)
	if ev := eventV2(t, events, "host_revoked"); ev.HostID != f.id {
		t.Fatal(ev)
	}
	for _, ws := range []*websocket.Conn{client, host, control} {
		assertClose(t, ws, 4401)
	}
	f.ws("/ws/v2/host/control?hostId="+f.id+"&bootInstanceId=C", "secret", 401)
	f.id = f.register("server")
	control, _ = f.control("C")
	eventV2(t, events, "host_online")
	client, host = f.pair(control)
	second := f.api("POST", "clients/enroll", f.key, map[string]string{"noise_pub_key": digest("two")}, 200)
	f.api("DELETE", "clients/"+f.client, second["client_token"].(string), nil, 204)
	for _, ws := range []*websocket.Conn{client, host, events} {
		assertClose(t, ws, 4401)
	}
	f.dial(401)
	f.token = second["client_token"].(string)
	client, host = f.pair(control)
	writeBinary(t, client, []byte("still online"))
	assertBinary(t, host, []byte("still online"))
	f.api("DELETE", "hosts/"+f.id, f.token, nil, 204)
}

func TestV2CloneConflict(t *testing.T) {
	for _, overlap := range []bool{true, false} {
		t.Run(fmt.Sprintf("overlap=%v", overlap), func(t *testing.T) {
			f := newV2Fixture(t, nil)
			events := f.ws("/ws/v2/client/events", f.token, 101)
			eventV2(t, events, "hosts_snapshot")
			control, _ := f.control("A")
			eventV2(t, events, "host_online")
			boot := "B"
			if !overlap {
				for _, b := range []string{"B", ""} {
					control.Close()
					eventV2(t, events, "host_offline")
					if b != "" {
						control, _ = f.control(b)
						eventV2(t, events, "host_online")
					}
				}
				boot = "A"
			}
			other := f.ws("/ws/v2/host/control?hostId="+f.id+"&bootInstanceId="+boot, "secret", 101)
			assertClose(t, other, 4409)
			if overlap {
				assertClose(t, control, 4409)
			}
			if ev := eventV2(t, events, "host_conflict"); !ev.Host.Conflict || ev.Host.Online || ev.Host.Status != "identity_conflict" {
				t.Fatal(ev)
			}
			f.dial(409)
		})
	}
}

func TestV2ProxyReloadAndConfig(t *testing.T) {
	old, err := loadConfig("deploy/moshi-relay.example.yaml")
	check(t, err)
	if old.Uplink.Enabled || old.Limits.TCP != 512 || old.Limits.TCPPerIP != 32 {
		t.Fatal("v1 defaults changed")
	}
	cfg, path := v2Config(t)
	data, err := os.ReadFile(path)
	check(t, err)
	if cfg.Limits.TCP != 2048 || cfg.Limits.TCPPerIP != 256 || cfg.Uplink.PairWriteSec != 20 || cfg.Uplink.PairWaitSec != 20 || cfg.Uplink.DrainSec != 15 || cfg.Uplink.StagingSec != 86400 {
		t.Fatal(cfg)
	}
	check(t, os.WriteFile(path, append(data, []byte("limits: {max_tcp_conns: 512, max_tcp_conns_per_ip: 32}\n")...), 0600))
	custom, err := loadConfig(path)
	check(t, err)
	if custom.Limits.TCP != 512 || custom.Limits.TCPPerIP != 32 {
		t.Fatal("overrode explicit limits")
	}
	check(t, os.WriteFile(path, bytes.ReplaceAll(data, []byte(`["127.0.0.1/32"]`), []byte("[]")), 0600))
	if _, err = loadConfig(path); err == nil {
		t.Fatal("accepted empty trust set")
	}
	cfg.Limits.TCPPerIP = 1
	cfg.Limits.IPPerMinute = 1
	_, key, err := initSpace(cfg.Uplink, "test")
	check(t, err)
	f := startV2(t, cfg, key, nil)
	h, l := f.h, f.h.tcp
	ip := netip.MustParseAddr("127.0.0.1")
	before := l.bucket(ip)
	if before.IsValid() || !l.acquire(before) || !l.acquire(before) || len(l.byIP) != 0 {
		t.Fatal("trusted proxy charged")
	}
	req := func(xff string, code int) {
		t.Helper()
		r := httptest.NewRequest("GET", "/api/v2/clients", nil)
		r.RemoteAddr = "127.0.0.1:9876"
		r.Header.Set("X-Forwarded-For", xff)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("got %d want %d", w.Code, code)
		}
	}
	req("192.0.2.1", 401)
	req("192.0.2.1", 429)
	req("192.0.2.2", 401)
	next := *cfg
	next.Proxies = []string{"192.0.2.0/24"}
	check(t, next.validate())
	check(t, h.reload(&next))
	req("192.0.2.3", 401)
	req("192.0.2.4", 429)
	after := l.bucket(ip)
	if !after.IsValid() || !l.acquire(after) || l.acquire(after) {
		t.Fatal("per-IP limit not restored")
	}
	l.release(before)
	l.release(before)
	if l.byIP[after] != 1 {
		t.Fatal("reload charged a previous connection")
	}
	l.release(after)
	bad := next
	bad.Limits.TCP++
	if h.reload(&bad) == nil {
		t.Fatal("changed listener cap at runtime")
	}
}

func TestV2BackgroundCollection(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.Uplink.StagingSec = 1 })
	_, err := f.h.v2.store.db.Exec("UPDATE hosts SET created_at=0")
	check(t, err)
	waitFor(t, 3*time.Second, func() bool {
		return f.h.v2.store.host(t.Context(), f.id, "secret") == errAuth
	})
}

func TestV2UnavailableLeavesV1Online(t *testing.T) {
	cfg, _ := v2Config(t)
	f := startV2(t, cfg, "", nil)
	f.api("GET", "/healthz", "", nil, 503)
	ws := f.ws("/ws?v=1&role=server&serverId=a", "secret-a", 101)
	readEvent(t, ws, "hello_ack")
	cfg = testConfig(t)
	h := newHub(cfg)
	defer h.shutdown(context.Background())
	for _, path := range []string{"/ws/v2/dial", "/api/v2/clients", "/healthz"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", path, nil))
		if w.Code != 404 {
			t.Fatalf("v1 exposes %s", path)
		}
	}
}

func TestV2DiscoveryExposesHostCapabilities(t *testing.T) {
	f := newV2Fixture(t, nil)
	j := f.api("POST", "join-tokens", f.token, nil, 200)
	joinToken := j["join_token"].(string)
	applied := true
	meta := map[string]any{
		"ssh_user":            "dev",
		"ssh_loopback_port":   22,
		"ssh_host_keys":       []string{"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestKey"},
		"auto_ssh_key_applied": applied,
		"attest_token_hash":   hashToken(joinToken),
		"attest_mac":          digest("mac-proof"),
		"arch":                "x86_64",
		"hostname":            "linux-core",
		"capabilities":        []string{"ssh", "core"},
	}
	reg := f.api("POST", "hosts/register", "", map[string]any{
		"join_token":    joinToken,
		"name":          "linux-core",
		"noise_pub_key": digest("core-host"),
		"secret_hash":   digest("core-secret"),
		"meta":          meta,
	}, 200)
	coreHostID := reg["host_id"].(string)

	// GET /api/v2/hosts exposes capabilities without leaking attestation secrets.
	listed := f.api("GET", "hosts", f.token, nil, 200)
	raw, _ := json.Marshal(listed)
	if strings.Contains(string(raw), "attest_mac") || strings.Contains(string(raw), "hash") {
		t.Fatalf("unexpected attestation metadata leaked: %s", raw)
	}
	var parsed struct {
		Hosts []hostInfo `json:"hosts"`
	}
	check(t, json.Unmarshal(raw, &parsed))
	var found *hostInfo
	for i := range parsed.Hosts {
		if parsed.Hosts[i].ID == coreHostID {
			found = &parsed.Hosts[i]
			break
		}
	}
	if found == nil || len(found.Capabilities) != 2 || found.Capabilities[0] != "ssh" || found.Capabilities[1] != "core" {
		t.Fatalf("expected [ssh core] capabilities in GET /hosts, got %+v", found)
	}

	// /ws/v2/client/events pushes capabilities in both hosts_snapshot and host_online.
	events := f.ws("/ws/v2/client/events", f.token, 101)
	snap := eventV2(t, events, "hosts_snapshot")
	var snapHost *hostInfo
	for i := range snap.Hosts {
		if snap.Hosts[i].ID == coreHostID {
			snapHost = &snap.Hosts[i]
			break
		}
	}
	if snapHost == nil || len(snapHost.Capabilities) != 2 || snapHost.Capabilities[1] != "core" {
		t.Fatalf("expected capabilities in hosts_snapshot, got %+v", snapHost)
	}

	control := f.ws("/ws/v2/host/control?hostId="+coreHostID+"&bootInstanceId=boot-core", "core-secret", 101)
	readEvent(t, control, "hello_ack")
	online := eventV2(t, events, "host_online")
	if online.Host.ID != coreHostID || !online.Host.Online || len(online.Host.Capabilities) != 2 || online.Host.Capabilities[1] != "core" {
		t.Fatalf("expected capabilities in host_online, got %+v", online.Host)
	}
}
