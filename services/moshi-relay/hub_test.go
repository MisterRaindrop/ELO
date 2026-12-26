package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }

type syncLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func captureRelayLogs(t *testing.T) *syncLogBuffer {
	t.Helper()
	logs := &syncLogBuffer{}
	prev := log.Writer()
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(prev) })
	return logs
}

func testConfig(t *testing.T) *config {
	t.Helper()
	c := defaultConfig()
	c.ListenAddr = "127.0.0.1:0"
	c.TLS = tlsSettings{Mode: "behind-proxy", MinVersion: "1.3"}
	c.Limits.IPPerMinute = 1000
	c.Servers = []serverSpec{{"a", "sha256:" + digest("secret-a")}, {"b", "sha256:" + digest("secret-b")}}
	if err := c.validate(); err != nil {
		t.Fatal(err)
	}
	return &c
}

type fixture struct {
	t   *testing.T
	h   *hub
	url string
}

func setup(t *testing.T, cfg *config, tune func(*hub)) *fixture {
	t.Helper()
	h := newHub(cfg)
	if tune != nil {
		tune(h)
	}
	s := httptest.NewServer(h)
	t.Cleanup(s.Close)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 7*time.Second)
		defer cancel()
		if err := h.shutdown(ctx); err != nil {
			t.Error(err)
		}
		h.global.mu.Lock()
		defer h.global.mu.Unlock()
		if h.global.used != 0 {
			t.Errorf("byte budget leaked: %d", h.global.used)
		}
	})
	return &fixture{t, h, "ws" + strings.TrimPrefix(s.URL, "http")}
}

func (f *fixture) dial(id, query, header, token string, status int) *websocket.Conn {
	f.t.Helper()
	headers := http.Header{}
	if header != "" {
		headers.Set(header, token)
	}
	ws, res, err := websocket.DefaultDialer.Dial(f.url+"/ws?v=1&serverId="+id+"&"+query, headers)
	if res == nil || res.StatusCode != status || (err == nil) != (status == http.StatusSwitchingProtocols) {
		f.t.Fatalf("dial %s %s: %v %v, want status %d", id, query, res, err, status)
	}
	if status != http.StatusSwitchingProtocols {
		_ = res.Body.Close()
	}
	if ws != nil {
		f.t.Cleanup(func() { _ = ws.Close() })
	}
	return ws
}

type controlEvent struct {
	Type     string `json:"type"`
	Gen      uint64 `json:"controlGen"`
	Rev      uint64 `json:"revision"`
	ID       string `json:"connectionId"`
	Kind     string `json:"kind"`
	DeviceID string `json:"deviceId"`
}

func readEvent(t *testing.T, ws *websocket.Conn, kind string) controlEvent {
	t.Helper()
	var event controlEvent
	_ = ws.SetReadDeadline(time.Now().Add(6 * time.Second))
	if err := ws.ReadJSON(&event); err != nil || event.Type != kind {
		t.Fatalf("control event %+v, want %s: %v", event, kind, err)
	}
	return event
}

func (f *fixture) control(id string) (*websocket.Conn, uint64) {
	f.t.Helper()
	ws := f.dial(id, "role=server", "Authorization", "Bearer secret-"+id, 101)
	gen := readEvent(f.t, ws, "hello_ack").Gen
	if gen == 0 {
		f.t.Fatal("missing generation")
	}
	return ws, gen
}

func device(id, token string, expires time.Time) allowlistDevice {
	return allowlistDevice{id, digest(token), expiresAt{expires}}
}

func setAllowlist(t *testing.T, ws *websocket.Conn, gen, rev uint64, devices []allowlistDevice, pairing *allowlistPairing) {
	t.Helper()
	if devices == nil {
		devices = []allowlistDevice{}
	}
	if err := ws.WriteJSON(allowlistUpdate{"allowlist_set", gen, &rev, devices, pairing}); err != nil {
		t.Fatal(err)
	}
	if ack := readEvent(t, ws, "allowlist_ack"); ack.Gen != gen || ack.Rev != rev {
		t.Fatalf("allowlist ACK %+v", ack)
	}
}

func (f *fixture) client(id, token string, status int) *websocket.Conn {
	return f.dial(id, "role=client&kind=interactive", "X-Moshi-Access", token, status)
}

func (f *fixture) claim(id string, gen uint64, cid string, status int) *websocket.Conn {
	return f.dial(id, fmt.Sprintf("role=server&connectionId=%s&controlGen=%d", cid, gen),
		"Authorization", "Bearer secret-"+id, status)
}

func assertClose(t *testing.T, ws *websocket.Conn, code int) {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(6 * time.Second))
	for {
		if _, _, err := ws.ReadMessage(); err != nil {
			if !websocket.IsCloseError(err, code) {
				t.Fatalf("close %v, want %d", err, code)
			}
			return
		}
	}
}

func writeBinary(t *testing.T, ws *websocket.Conn, payload []byte) {
	t.Helper()
	_ = ws.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := ws.WriteMessage(websocket.BinaryMessage, payload); err != nil {
		t.Fatal(err)
	}
}

func assertBinary(t *testing.T, ws *websocket.Conn, expected []byte) {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(6 * time.Second))
	kind, payload, err := ws.ReadMessage()
	if err != nil || kind != websocket.BinaryMessage || !bytes.Equal(payload, expected) {
		t.Fatalf("binary type=%d bytes=%d (want %d) err=%v", kind, len(payload), len(expected), err)
	}
}

func TestProbeDoesNotReplaceControlAndReportsTrustedDevice(t *testing.T) {
	f := setup(t, testConfig(t), nil)
	control, gen := f.control("a")
	devices := []allowlistDevice{device("phone", "access", time.Now().Add(time.Hour))}
	setAllowlist(t, control, gen, 1, devices, nil)
	f.dial("a", "role=probe", "Authorization", "Bearer wrong", 401)
	probe := f.dial("a", "role=probe", "Authorization", "Bearer secret-a", 101)
	if readEvent(t, probe, "hello_ack").Gen != 0 {
		t.Fatal("probe leaked the relay's control generation")
	}
	setAllowlist(t, control, gen, 2, devices, nil)
	client := f.client("a", "access", 101)
	connected := readEvent(t, control, "connected")
	if connected.DeviceID != "phone" {
		t.Fatalf("connected event reported device %q", connected.DeviceID)
	}
	mac := f.claim("a", gen, connected.ID, 101)
	_ = mac.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4401, ""), time.Now().Add(time.Second))
	assertClose(t, client, 4401)
}

func TestAdmissionRevocationIsolationAndControlReplacement(t *testing.T) {
	cfg := testConfig(t)
	cfg.Limits.Clients = 3
	f := setup(t, cfg, nil)
	f.client("unknown", "one", 404)
	assertClose(t, f.client("a", "one", 101), 4404)
	f.dial("a", "role=server", "Authorization", "Bearer secret-b", 401)
	f.dial("a", "role=server", "Origin", "", 403)
	a, gen := f.control("a")
	b, genB := f.control("b")
	assertClose(t, f.client("a", "one", 101), 4503)
	now := time.Now()
	one, two := device("phone-one", "one", now.Add(time.Minute)), device("phone-two", "two", now.Add(time.Minute))
	setAllowlist(t, a, gen, 1, []allowlistDevice{one, two, device("expired", "old", now.Add(-time.Second))}, nil)
	setAllowlist(t, b, genB, 1, nil, nil)
	assertClose(t, f.client("b", "one", 101), 4401)
	assertClose(t, f.client("a", "old", 101), 4401)

	client := f.client("a", "one", 101)
	event := readEvent(t, a, "connected")
	if event.Gen != gen || event.Kind != "interactive" || len(event.ID) != 32 {
		t.Fatalf("connected event %+v", event)
	}
	f.claim("b", genB, event.ID, 404)
	f.claim("a", gen+1, event.ID, 404)
	writeBinary(t, client, []byte("pending handshake"))
	data := f.claim("a", gen, event.ID, 101)
	f.claim("a", gen, event.ID, 404)
	assertBinary(t, data, []byte("pending handshake"))

	pending := f.client("a", "one", 101)
	pendingID := readEvent(t, a, "connected").ID
	other := f.client("a", "two", 101)
	otherData := f.claim("a", gen, readEvent(t, a, "connected").ID, 101)
	f.client("a", "two", 429)
	setAllowlist(t, a, gen, 2, []allowlistDevice{two}, nil)
	assertClose(t, client, 4401)
	assertClose(t, data, 4401)
	assertClose(t, pending, 4401)
	f.claim("a", gen, pendingID, 404)
	assertClose(t, f.client("a", "one", 101), 4401)
	writeBinary(t, otherData, []byte("still here"))
	assertBinary(t, other, []byte("still here"))

	replace, newGen := f.control("a")
	if newGen <= gen {
		t.Fatal("generation did not advance")
	}
	assertClose(t, other, 1012)
	assertClose(t, a, 1012)
	assertClose(t, f.client("a", "two", 101), 4503)
	setAllowlist(t, replace, newGen, 1, []allowlistDevice{two}, nil)
	setAllowlist(t, b, genB, 2, nil, nil)
}

func TestAllowlistRotatesTokensAndRevokesShortenedExpiry(t *testing.T) {
	f := setup(t, testConfig(t), nil)
	control, gen := f.control("a")
	expiry := time.Now().Add(time.Minute)
	setAllowlist(t, control, gen, 1, []allowlistDevice{device("phone", "old", expiry)}, nil)

	for _, update := range []struct {
		token    string
		next     allowlistDevice
		revision uint64
	}{
		{"old", device("phone", "new", expiry), 2},
		{"new", device("phone", "new", time.Now().Add(-time.Second)), 3},
	} {
		active := f.client("a", update.token, 101)
		data := f.claim("a", gen, readEvent(t, control, "connected").ID, 101)
		pending := f.client("a", update.token, 101)
		pendingID := readEvent(t, control, "connected").ID
		writeBinary(t, pending, []byte("pending Noise initiation"))
		setAllowlist(t, control, gen, update.revision, []allowlistDevice{update.next}, nil)
		for _, conn := range []*websocket.Conn{active, data, pending} {
			assertClose(t, conn, 4401)
		}
		assertClose(t, f.client("a", update.token, 101), 4401)
		f.claim("a", gen, pendingID, 404)
	}
}

func TestDeviceConnectionCapAndAuthenticatedClaimsAfterRateLimit(t *testing.T) {
	cfg := testConfig(t)
	cfg.Limits.IPPerMinute = 5
	cfg.Limits.Clients = 70
	cfg.Limits.PerDevice = 2
	f := setup(t, cfg, nil)
	control, gen := f.control("a")
	f.h.mu.Lock()
	capacity := cap(f.h.macs["a"].control.peer.queue)
	f.h.mu.Unlock()
	if capacity < 78 || controlQueueSize(32) < 64 {
		t.Fatalf("control queue is undersized: %d", capacity)
	}
	now := time.Now().Add(time.Minute)
	setAllowlist(t, control, gen, 1, []allowlistDevice{device("one", "one", now), device("two", "two", now)}, nil)
	first := f.client("a", "one", 101)
	f.claim("a", gen, readEvent(t, control, "connected").ID, 101)
	f.client("a", "one", 101)
	readEvent(t, control, "connected")
	f.client("a", "one", 429)
	second := f.client("a", "two", 101)
	pending := readEvent(t, control, "connected").ID
	f.dial("a", "role=server", "Authorization", "Bearer invalid", 401)
	f.dial("a", "role=server", "Authorization", "Bearer invalid", 429)
	f.client("a", "two", 429)
	claimed := f.claim("a", gen, pending, 101)
	writeBinary(t, second, []byte("successful claim at rate limit"))
	assertBinary(t, claimed, []byte("successful claim at rate limit"))
	f.control("a")
	assertClose(t, first, 1012)
}

func TestConnectedQueueOverflowEvictsOnlyItsPair(t *testing.T) {
	control := &control{ready: true, gen: 1, devices: map[string]tokenEntry{
		"phone": {hash: sha256.Sum256([]byte("token")), expiry: time.Now().Add(time.Minute)},
	}, peer: &peer{queue: make(chan outgoing, controlQueueSize(32)), stop: make(chan struct{})}}
	f := setup(t, testConfig(t), func(h *hub) { h.macs["a"].control = control })
	// Keep the Control writer stalled so overflow is deterministic.
	first := f.client("a", "token", 101)
	var event controlEvent
	if err := json.Unmarshal((<-control.peer.queue).payload, &event); err != nil {
		t.Fatal(err)
	}
	for range cap(control.peer.queue) {
		control.peer.queue <- outgoing{}
	}
	assertClose(t, f.client("a", "token", 101), 1011)
	f.h.mu.Lock()
	mac := f.h.macs["a"]
	retained := mac.control == control && len(mac.pairs) == 1 && len(mac.byDevice["phone"]) == 1 && mac.pairs[event.ID] != nil
	f.h.mu.Unlock()
	if !retained {
		t.Fatal("overflow changed the Control or another pair")
	}
	data := f.claim("a", 1, event.ID, 101)
	writeBinary(t, first, []byte("survivor"))
	assertBinary(t, data, []byte("survivor"))
}

func TestAllowlistRejectsStaleGenerationAndRevision(t *testing.T) {
	f := setup(t, testConfig(t), nil)
	for _, invalid := range []string{"missing-revision", "stale-revision", "foreign-generation"} {
		t.Run(invalid, func(t *testing.T) {
			ws, gen := f.control("a")
			setAllowlist(t, ws, gen, 3, nil, nil)
			rev := uint64(4)
			update := allowlistUpdate{"allowlist_set", gen, &rev, []allowlistDevice{}, nil}
			switch invalid {
			case "missing-revision":
				update.Revision = nil
			case "stale-revision":
				rev = 3
			case "foreign-generation":
				update.Gen++
			}
			if err := ws.WriteJSON(update); err != nil {
				t.Fatal(err)
			}
			assertClose(t, ws, 1002)
			assertClose(t, f.client("a", "token", 101), 4404)
		})
	}
}

func TestPairingGraceAndPendingTimeout(t *testing.T) {
	f := setup(t, testConfig(t), func(h *hub) {
		h.pendingTimeout = 700 * time.Millisecond
		h.pairingGrace = 180 * time.Millisecond
	})
	ws, gen := f.control("a")
	now := time.Now().Add(time.Minute)
	device := device("phone", "token", now)
	pairing := &allowlistPairing{digest("pair-token"), expiresAt{now}}
	setAllowlist(t, ws, gen, 1, []allowlistDevice{device}, pairing)

	logs := captureRelayLogs(t)

	pending := f.client("a", "token", 101)
	id := readEvent(t, ws, "connected").ID
	assertClose(t, pending, 4504)
	f.claim("a", gen, id, 404)
	f.claim("a", gen, "mysecret", 404)
	waitFor(t, time.Second, func() bool {
		text := logs.String()
		return strings.Contains(text, "relay pair timed out (4504)") && strings.Contains(text, "conn=invalid")
	})
	logText := logs.String()
	for _, want := range []string{"relay pair timed out (4504)", "server=a", "conn=" + id[:8], "claimed=false", "relay claim rejected", "reason=pair_missing", "conn=invalid"} {
		if !strings.Contains(logText, want) {
			t.Fatalf("expected %q in relay logs, got:\n%s", want, logText)
		}
	}
	for _, secret := range []string{"secret-a", "token", id, "127.0.0.1", "mysecret"} {
		if strings.Contains(logText, secret) {
			t.Fatalf("unexpected sensitive value %q leaked in relay logs:\n%s", secret, logText)
		}
	}

	// Failed Mac WebSocket upgrade logs a sanitized class without raw IP/port and allows reclaiming the pair.
	reclaimClient := f.client("a", "token", 101)
	reclaimID := readEvent(t, ws, "connected").ID
	badURL := "http" + strings.TrimPrefix(f.url, "ws") +
		fmt.Sprintf("/ws?v=1&role=server&serverId=a&connectionId=%s&controlGen=%d", reclaimID, gen)
	badReq, err := http.NewRequest("GET", badURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	badReq.Header.Set("Authorization", "Bearer secret-a")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad upgrade status = %d, want 400", badResp.StatusCode)
	}
	waitFor(t, time.Second, func() bool {
		return strings.Contains(logs.String(), "relay mac data upgrade failed")
	})
	upgradeLogs := logs.String()
	for _, want := range []string{"relay mac data upgrade failed", "conn=" + reclaimID[:8], "reason=bad_handshake"} {
		if !strings.Contains(upgradeLogs, want) {
			t.Fatalf("expected %q in upgrade logs, got:\n%s", want, upgradeLogs)
		}
	}
	for _, secret := range []string{"secret-a", "token", reclaimID, "127.0.0.1"} {
		if strings.Contains(upgradeLogs, secret) {
			t.Fatalf("unexpected sensitive value %q leaked in upgrade logs:\n%s", secret, upgradeLogs)
		}
	}
	reclaimedMac := f.claim("a", gen, reclaimID, 101)
	writeBinary(t, reclaimedMac, []byte("recovered"))
	assertBinary(t, reclaimClient, []byte("recovered"))
	reclaimedMac.Close()
	reclaimClient.Close()
	active := f.client("a", "pair-token", 101)
	mac := f.claim("a", gen, readEvent(t, ws, "connected").ID, 101)
	unused := f.client("a", "pair-token", 101)
	readEvent(t, ws, "connected")
	setAllowlist(t, ws, gen, 2, []allowlistDevice{device}, nil)
	assertClose(t, f.client("a", "pair-token", 101), 4401)
	assertClose(t, unused, 4401)
	writeBinary(t, mac, []byte("pair result"))
	assertBinary(t, active, []byte("pair result"))
	assertClose(t, active, 1000)
	assertClose(t, mac, 1000)
	setAllowlist(t, ws, gen, 3, []allowlistDevice{device}, nil)
}

func TestExactMessageBoundaryAndPendingLimit(t *testing.T) {
	f := setup(t, testConfig(t), nil)
	ws, gen := f.control("a")
	setAllowlist(t, ws, gen, 1, []allowlistDevice{device("phone", "token", time.Now().Add(time.Minute))}, nil)
	pending := f.client("a", "token", 101)
	writeBinary(t, pending, bytes.Repeat([]byte("p"), pendingBytes+1))
	readEvent(t, ws, "connected")
	assertClose(t, pending, 1009)

	client := f.client("a", "token", 101)
	event := readEvent(t, ws, "connected")
	writeBinary(t, client, bytes.Repeat([]byte("p"), pendingBytes))
	mac := f.claim("a", gen, event.ID, 101)
	assertBinary(t, mac, bytes.Repeat([]byte("p"), pendingBytes))
	expected := bytes.Repeat([]byte("x"), maxMessage)
	writeBinary(t, client, expected)
	assertBinary(t, mac, expected)
	writeBinary(t, mac, expected)
	assertBinary(t, client, expected)
	writeBinary(t, client, append(expected, 1))
	assertClose(t, client, 1009)
	assertClose(t, mac, 1009)
	setAllowlist(t, ws, gen, 2, nil, nil)
}

func TestPendingRejectsSecondPacketAndRacingClaimsAreSingleUse(t *testing.T) {
	f := setup(t, testConfig(t), nil)
	ws, gen := f.control("a")
	setAllowlist(t, ws, gen, 1, []allowlistDevice{device("phone", "token", time.Now().Add(time.Minute))}, nil)
	pending := f.client("a", "token", 101)
	writeBinary(t, pending, []byte("one"))
	writeBinary(t, pending, []byte("two"))
	readEvent(t, ws, "connected")
	assertClose(t, pending, 1002)

	live := f.client("a", "token", 101)
	cid := readEvent(t, ws, "connected").ID
	results := make(chan int, 8)
	var attempts sync.WaitGroup
	for range cap(results) {
		attempts.Go(func() {
			headers := http.Header{"Authorization": []string{"Bearer secret-a"}}
			url := fmt.Sprintf("%s/ws?v=1&serverId=a&role=server&controlGen=%d&connectionId=%s", f.url, gen, cid)
			conn, response, _ := websocket.DefaultDialer.Dial(url, headers)
			if response == nil {
				results <- 0
				return
			}
			results <- response.StatusCode
			if conn != nil {
				t.Cleanup(func() { _ = conn.Close() })
			} else {
				_ = response.Body.Close()
			}
		})
	}
	attempts.Wait()
	close(results)
	var accepted int
	for status := range results {
		switch status {
		case 101:
			accepted++
		case 404:
		default:
			t.Errorf("claim returned %d", status)
		}
	}
	if accepted != 1 {
		t.Fatalf("%d successful claims, want 1", accepted)
	}
	setAllowlist(t, ws, gen, 2, nil, nil)
	assertClose(t, live, 4401)
}

func TestSlowConsumerEvictionKeepsControlResponsive(t *testing.T) {
	cfg := testConfig(t)
	cfg.Limits.PairBytes = 2 * 1024 * 1024
	f := setup(t, cfg, func(h *hub) { h.pingInterval = 20 * time.Millisecond; h.controlDeadline = 2 * time.Second })
	control, gen := f.control("a")
	entry := device("phone", "token", time.Now().Add(time.Minute))
	setAllowlist(t, control, gen, 1, []allowlistDevice{entry}, nil)
	client := f.client("a", "token", 101)
	id := readEvent(t, control, "connected").ID
	slow := f.claim("a", gen, id, 101)
	pong := "slow-data-path"
	slow.SetPongHandler(func(payload string) error {
		if payload != pong {
			t.Errorf("slow data Pong payload %q, want %q", payload, pong)
		}
		return errSplice
	})
	_ = slow.SetReadDeadline(time.Now().Add(time.Second))
	if err := slow.WriteControl(websocket.PingMessage, []byte(pong), time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := slow.ReadMessage(); !errors.Is(err, errSplice) {
		t.Fatalf("slow Data WS did not return Pong: %v", err)
	}
	if err := slow.UnderlyingConn().(*net.TCPConn).SetReadBuffer(1024); err != nil {
		t.Fatal(err)
	}
	writeBinary(t, client, []byte("first"))
	message := bytes.Repeat([]byte("z"), maxMessage)
	var upstream *net.TCPConn
	waitFor(t, time.Second, func() bool {
		f.h.mu.Lock()
		defer f.h.mu.Unlock()
		if p := f.h.macs["a"].pairs[id]; p != nil && p.mac != nil {
			upstream = p.mac.ws.UnderlyingConn().(*net.TCPConn)
		}
		return upstream != nil
	})
	if err := upstream.SetWriteBuffer(1024); err != nil {
		t.Fatal(err)
	}

	ping := make(chan struct{}, 1)
	control.SetPingHandler(func(message string) error {
		select {
		case ping <- struct{}{}:
		default:
		}
		return control.WriteControl(websocket.PongMessage, []byte(message), time.Now().Add(time.Second))
	})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for range 64 {
			_ = client.SetWriteDeadline(time.Now().Add(time.Second))
			if client.WriteMessage(websocket.BinaryMessage, message) != nil {
				return
			}
		}
	}()
	waitFor(t, time.Second, func() bool {
		f.h.mu.Lock()
		defer f.h.mu.Unlock()
		return f.h.macs["a"].pairs[id] == nil
	})
	ack := make(chan controlEvent, 1)
	go func() {
		var event controlEvent
		_ = control.SetReadDeadline(time.Now().Add(2 * time.Second))
		_ = control.ReadJSON(&event)
		ack <- event
	}()
	select {
	case <-ping:
	case <-time.After(time.Second):
		t.Fatal("control WS Ping stalled behind slow data socket")
	}
	revision := uint64(2)
	if err := control.WriteJSON(allowlistUpdate{"allowlist_set", gen, &revision, []allowlistDevice{entry}, nil}); err != nil {
		t.Fatal(err)
	}
	if event := <-ack; event.Type != "allowlist_ack" || event.Rev != 2 {
		t.Fatalf("control was starved: %+v", event)
	}
	assertClose(t, client, 1011)
	<-done
	_ = slow.Close()
}

func TestBudgetReservationAndExactRelease(t *testing.T) {
	g, s, pair := &memoryBudget{limit: 12_000}, &memoryBudget{limit: 8192}, &memoryBudget{limit: 4096}
	layers := [3]*memoryBudget{g, s, pair}
	packet1, err := readPacket(bytes.NewReader(make([]byte, 4096)), 4096, layers)
	if err != nil {
		t.Fatal(err)
	}
	stalled := packetReader{Reader: bytes.NewReader(make([]byte, 1)), budgetWait: 20 * time.Millisecond}
	if _, err := readPacket(stalled, 4096, layers); err != errBudget {
		t.Fatalf("expected pair budget error, got %v", err)
	}
	packet1.release()
	packet1.release()
	if g.used != 0 || s.used != 0 || pair.used != 0 {
		t.Fatal("reservation was not released exactly once")
	}
	for i, budgets := range [][3]*memoryBudget{{{limit: 20}, s, pair}, {g, {limit: 20}, pair}} {
		if _, err := readPacket(bytes.NewReader(make([]byte, 1)), 4096, budgets); err != errBudget {
			t.Fatalf("layer %d was not enforced: %v", i, err)
		}
	}
	if g.used != 0 || s.used != 0 || pair.used != 0 {
		t.Fatal("failed reservation was not rolled back")
	}
}

func TestProxyTrustRateLimitAndLRU(t *testing.T) {
	cfg := testConfig(t)
	cfg.Proxies = []string{"127.0.0.0/8", "192.0.2.0/24"}
	cfg.Limits.IPPerMinute = 1
	if err := cfg.validate(); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest("GET", "/ws", nil)
	req.RemoteAddr = "127.0.0.1:1234"
	req.Header.Set("X-Forwarded-For", "203.0.113.99, 198.51.100.2, 192.0.2.1")
	if got := cfg.clientIP(req).String(); got != "198.51.100.2" {
		t.Fatalf("trusted proxy resolution returned %s", got)
	}
	req.RemoteAddr = "198.51.100.3:1234"
	if got := cfg.clientIP(req).String(); got != "198.51.100.3" {
		t.Fatalf("untrusted proxy resolution returned %s", got)
	}
	self := *cfg
	self.TLS.Mode = "self-signed"
	req.RemoteAddr = "127.0.0.1:1234"
	if got := self.clientIP(req).String(); got != "127.0.0.1" {
		t.Fatalf("self-signed accepted forwarding: %s", got)
	}
	f := setup(t, cfg, nil)
	assertClose(t, f.client("a", "no", 101), 4404)
	f.client("a", "no", 429)

	l := ipLimiter{}
	now := time.Now()
	if !l.allow(netip.MustParseAddr("2001:db8:1:2::1"), now, 1) ||
		l.allow(netip.MustParseAddr("2001:db8:1:2:ffff::2"), now, 1) ||
		!l.allow(netip.MustParseAddr("2001:db8:1:3::1"), now, 1) {
		t.Fatal("IPv6 request limit did not group by /64")
	}
	for i := range maxRateIPs + 1 {
		l.allow(netip.AddrFrom4([4]byte{198, 51, byte(i >> 8), byte(i)}), now, 1)
	}
	last := netip.AddrFrom4([4]byte{198, 51, byte(maxRateIPs >> 8), byte(maxRateIPs % 256)})
	if len(l.byIP) != maxRateIPs || l.allow(last, now, 1) || !l.allow(last, now.Add(time.Minute), 1) {
		t.Fatal("IP limiter cap, window or order failed")
	}
}

type addressedConn struct {
	net.Conn
	address net.Addr
}

func (c addressedConn) RemoteAddr() net.Addr { return c.address }

type queuedListener struct {
	net.Listener
	connections chan net.Conn
}

func (l queuedListener) Accept() (net.Conn, error) { return <-l.connections, nil }

func TestTCPPerIPLimitGroupsIPv6AndReleasesOnClose(t *testing.T) {
	raw := queuedListener{connections: make(chan net.Conn, 4)}
	listener := &limitListener{Listener: raw, slots: make(chan struct{}, 4), perIP: 1, byIP: make(map[netip.Addr]int)}
	dial := func(address string) net.Conn {
		received, sender := net.Pipe()
		t.Cleanup(func() { _ = received.Close(); _ = sender.Close() })
		raw.connections <- addressedConn{received, net.TCPAddrFromAddrPort(netip.MustParseAddrPort(address))}
		return sender
	}
	accept := func() net.Conn {
		t.Helper()
		conn, err := listener.Accept()
		if err != nil {
			t.Fatal(err)
		}
		return conn
	}
	dial("[2001:db8:1:2::1]:123")
	first := accept()
	rejected := dial("[2001:db8:1:2:ffff::2]:124")
	dial("[2001:db8:1:3::1]:125")
	other := accept()
	_ = rejected.SetReadDeadline(time.Now().Add(time.Second))
	if _, err := rejected.Read(make([]byte, 1)); err != io.EOF {
		t.Fatalf("connection from the same IPv6 /64 was not closed: %v", err)
	}
	_ = first.Close()
	_ = first.Close()
	dial("[2001:db8:1:2::2]:126")
	replacement := accept()
	_ = replacement.Close()
	_ = other.Close()
	if len(listener.slots) != 0 || len(listener.byIP) != 0 {
		t.Fatal("connection slots were not released")
	}
}

type temporaryAcceptListener struct {
	net.Listener
	once sync.Once
}

func (l *temporaryAcceptListener) Accept() (net.Conn, error) {
	var temporary error
	l.once.Do(func() { temporary = &net.OpError{Op: "accept", Net: "tcp", Err: syscall.EMFILE} })
	if temporary != nil {
		return nil, temporary
	}
	return l.Listener.Accept()
}

func TestTLSAcceptRetriesTemporaryFailure(t *testing.T) {
	cfg, _ := v2Config(t)
	cfg.TLS.Mode = "self-signed"
	cfg.TLS.PublicIPs = []string{"127.0.0.1"}
	server, fingerprint, err := relayTLS(cfg, false)
	check(t, err)
	raw := newLocalListener()
	listener := newHandshakeListener(&temporaryAcceptListener{Listener: raw}, server, time.Second)
	defer listener.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, _ := listener.Accept()
		accepted <- conn
	}()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	conn, err := raw.dial(ctx, "tcp", raw.Addr().String())
	check(t, err)
	roots := x509.NewCertPool()
	roots.AddCert(server.Certificates[0].Leaf)
	client := tls.Client(conn, &tls.Config{RootCAs: roots, ServerName: "127.0.0.1"})
	defer client.Close()
	check(t, client.HandshakeContext(ctx))
	if digest(string(client.ConnectionState().PeerCertificates[0].Raw)) != fingerprint {
		t.Fatal("recovered connection presented a different certificate")
	}
	select {
	case conn := <-accepted:
		if conn == nil {
			t.Fatal("listener stopped on a temporary error")
		}
		_ = conn.Close()
	case <-time.After(time.Second):
		t.Fatal("listener did not accept the recovered connection")
	}
}

func TestSelfSignedTLSFingerprintAndPreHandshakeTCPLimit(t *testing.T) {
	cfg := testConfig(t)
	cfg.TLS = tlsSettings{Mode: "self-signed", MinVersion: "1.3", PublicIPs: []string{"127.0.0.1"}, CertDir: t.TempDir()}
	cfg.Limits.TCP = 1
	cfg.Limits.HandshakeSec = 1
	l, err := listen(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	accepted := make(chan net.Conn, 1)
	go func() {
		conn, _ := l.Accept()
		accepted <- conn
	}()
	addr := l.Addr().String()
	stalled, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer stalled.Close()
	raw := l.(*handshakeListener).Listener.(*limitListener)
	waitFor(t, time.Second, func() bool { return len(raw.slots) == 1 })
	insecure := &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS13, NextProtos: []string{"http/1.1"}}
	dialer := &net.Dialer{Timeout: 500 * time.Millisecond}
	if conn, err := tls.DialWithDialer(dialer, "tcp", addr, insecure); err == nil {
		conn.Close()
		t.Fatal("TCP limit allowed an extra TLS handshake")
	}
	waitFor(t, 2*time.Second, func() bool { return len(raw.slots) == 0 })
	old := insecure.Clone()
	old.MinVersion, old.MaxVersion = tls.VersionTLS12, tls.VersionTLS12
	if c, err := tls.DialWithDialer(dialer, "tcp", addr, old); err == nil {
		c.Close()
		t.Fatal("TLS 1.2 was accepted")
	}
	waitFor(t, time.Second, func() bool { return len(raw.slots) == 0 })
	conn, err := tls.DialWithDialer(dialer, "tcp", addr, insecure)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	peer := <-accepted
	defer peer.Close()
	state := conn.ConnectionState()
	leaf := state.PeerCertificates[0]
	fingerprint := fmt.Sprintf("%x", sha256.Sum256(leaf.Raw))
	pub, ec := leaf.PublicKey.(*ecdsa.PublicKey)
	if state.Version != tls.VersionTLS13 || state.NegotiatedProtocol != "http/1.1" ||
		leaf.VerifyHostname("127.0.0.1") != nil || leaf.IsCA || !leaf.BasicConstraintsValid || !ec ||
		pub.Params().BitSize != 256 || leaf.KeyUsage != x509.KeyUsageDigitalSignature ||
		len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageServerAuth ||
		time.Until(leaf.NotAfter) < 3650*24*time.Hour {
		t.Fatal("TLS certificate or negotiation differs from the specification")
	}
	for _, name := range []string{"relay-key.pem", "relay-cert.pem", "fingerprint.txt"} {
		info, err := os.Stat(filepath.Join(cfg.TLS.CertDir, name))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("certificate file %s: %v %v", name, info, err)
		}
	}
	saved, err := os.ReadFile(filepath.Join(cfg.TLS.CertDir, "fingerprint.txt"))
	if err != nil || string(saved) != fingerprint+"\n" {
		t.Fatalf("fingerprint file %q: %v", saved, err)
	}
	previous, err := os.Readlink(filepath.Join(cfg.TLS.CertDir, currentCert))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(cfg.TLS.CertDir, 0755); err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(cfg.TLS.CertDir, previous, "relay-key.pem")
	if err := os.Chmod(keyPath, 0644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := relayTLS(cfg, false); err == nil {
		t.Fatal("loaded a private key with loose permissions")
	}
	info, err := os.Stat(cfg.TLS.CertDir)
	if err != nil || info.Mode().Perm() != 0700 {
		t.Fatalf("TLS dir permissions were not tightened: %v, %v", info, err)
	}
	if err := os.Chmod(keyPath, 0600); err != nil {
		t.Fatal(err)
	}
	_, persisted, err := relayTLS(cfg, false)
	if err != nil || persisted != fingerprint {
		t.Fatalf("restart changed the fingerprint: %v", err)
	}
	_, rotated, err := relayTLS(cfg, true)
	if err != nil || rotated == fingerprint {
		t.Fatalf("certificate regeneration failed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(cfg.TLS.CertDir, previous)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("regeneration retained previous private key directory: %v", err)
	}
}

func waitFor(t *testing.T, timeout time.Duration, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestShutdownClosesUpgradedWebSocketsAndDrainsWorkers(t *testing.T) {
	baseline := runtime.NumGoroutine()
	t.Run("close and drain", checkShutdown)
	waitFor(t, 2*time.Second, func() bool { return runtime.NumGoroutine() <= baseline })
}

func checkShutdown(t *testing.T) {
	f := setup(t, testConfig(t), nil)
	a, gen := f.control("a")
	setAllowlist(t, a, gen, 1, []allowlistDevice{device("phone", "token", time.Now().Add(time.Minute))}, nil)
	pending := f.client("a", "token", 101)
	writeBinary(t, pending, []byte("queued"))
	readEvent(t, a, "connected")
	active := f.client("a", "token", 101)
	mac := f.claim("a", gen, readEvent(t, a, "connected").ID, 101)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := f.h.shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	for _, ws := range []*websocket.Conn{a, pending, active, mac} {
		assertClose(t, ws, 1001)
	}
	f.client("a", "token", 503)
	if len(f.h.macs["a"].pairs) != 0 || f.h.macs["a"].control != nil {
		t.Fatal("shutdown retained live handlers")
	}
}

func TestConfigRequiresLoopbackAndExactMessageLimit(t *testing.T) {
	cfg := testConfig(t)
	for _, address := range []string{"127.0.0.1:8443", "[::1]:8443", "localhost:8443"} {
		cfg.ListenAddr = address
		if err := cfg.validate(); err != nil {
			t.Errorf("rejected loopback %s: %v", address, err)
		}
	}
	for _, address := range []string{"0.0.0.0:8443", ":8443", "[::]:8443", "192.0.2.1:8443"} {
		cfg.ListenAddr = address
		if err := cfg.validate(); err == nil {
			t.Errorf("accepted plaintext on %s", address)
		}
	}
	cfg.TLS.AllowPlaintextNonLoopback = true
	if err := cfg.validate(); err != nil {
		t.Fatalf("explicit non-loopback opt-in rejected: %v", err)
	}
	for _, limit := range []int64{maxMessage - 1, maxMessage + 1} {
		cfg.Limits.WSBytes = limit
		if err := cfg.validate(); err == nil {
			t.Errorf("accepted WebSocket message limit %d", limit)
		}
	}
}

func TestConfigAndSIGHUPReload(t *testing.T) {
	path := filepath.Join(t.TempDir(), "relay.yaml")
	writeConfig := func(secret, extra string) {
		t.Helper()
		yaml := fmt.Sprintf("listen_addr: '127.0.0.1:0'\ntls:\n  mode: behind-proxy\nlimits:\n  ip_rate_limit_per_min: 1000\nservers:\n  - server_id: a\n    server_secret_hash: 'sha256:%s'\n%s", digest(secret), extra)
		if err := os.WriteFile(path, []byte(yaml), 0600); err != nil {
			t.Fatal(err)
		}
	}
	writeConfig("secret-a", "unknown: true\n")
	if _, err := loadConfig(path); err == nil {
		t.Fatal("accepted an unknown YAML key")
	}
	writeConfig("secret-a", "---\n{}\n")
	if _, err := loadConfig(path); err == nil {
		t.Fatal("accepted a second YAML document")
	}
	writeConfig("secret-a", "")
	command := exec.Command(os.Args[0], "-test.run=^TestRelayProcessHelper$")
	command.Env = append(os.Environ(), "MOSHI_RELAY_TEST_CONFIG="+path)
	stderr, err := command.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = command.Process.Kill(); _ = command.Wait() })
	logs := make(chan string, 32)
	go func() {
		defer close(logs)
		scanner := bufio.NewScanner(stderr)
		for scanner.Scan() {
			logs <- scanner.Text()
		}
	}()
	waitLog := func(want string) string {
		t.Helper()
		timeout := time.After(5 * time.Second)
		for {
			select {
			case line, ok := <-logs:
				if !ok {
					t.Fatalf("process exited before %q", want)
				}
				if _, suffix, ok := strings.Cut(line, want); ok {
					return suffix
				}
			case <-timeout:
				t.Fatalf("no log for %q", want)
			}
		}
	}
	f := &fixture{t: t, url: "ws://" + waitLog("listening on ")}
	ws, gen := f.control("a")
	writeConfig("new-secret", "unknown: true\n")
	if err := command.Process.Signal(syscall.SIGHUP); err != nil {
		t.Fatal(err)
	}
	waitLog("configuration reload rejected")
	setAllowlist(t, ws, gen, 1, []allowlistDevice{device("phone", "token", time.Now().Add(time.Minute))}, nil)
	client := f.client("a", "token", 101)
	mac := f.claim("a", gen, readEvent(t, ws, "connected").ID, 101)
	pending := f.client("a", "token", 101)
	readEvent(t, ws, "connected")
	writeConfig("new-secret", "")
	if err := command.Process.Signal(syscall.SIGHUP); err != nil {
		t.Fatal(err)
	}
	waitLog("configuration reloaded")
	assertClose(t, ws, 4401)
	for _, conn := range []*websocket.Conn{client, mac, pending} {
		assertClose(t, conn, 1012)
	}
	f.dial("a", "role=server", "Authorization", "Bearer secret-a", 401)
	newControl := f.dial("a", "role=server", "Authorization", "Bearer new-secret", 101)
	if readEvent(t, newControl, "hello_ack").Gen <= gen {
		t.Fatal("reload reset control generation")
	}
	if err := command.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	assertClose(t, newControl, 1001)
	if err := command.Wait(); err != nil {
		t.Fatal(err)
	}
}

func TestRelayProcessHelper(t *testing.T) {
	path := os.Getenv("MOSHI_RELAY_TEST_CONFIG")
	if path == "" {
		t.Skip("only used by SIGHUP subprocess test")
	}
	if err := run([]string{"-config", path}); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func TestControlSurvivesExhaustedDataBudgets(t *testing.T) {
	f := setup(t, testConfig(t), nil)
	ws, gen := f.control("a")
	for _, budget := range []*memoryBudget{&f.h.global, f.h.macs["a"].budget} {
		if !budget.reserve(budget.limit) {
			t.Fatal("unable to fill data budget")
		}
		defer budget.release(budget.limit)
	}
	rev := uint64(1)
	b, err := json.Marshal(allowlistUpdate{"allowlist_set", gen, &rev, []allowlistDevice{}, nil})
	check(t, err)
	check(t, ws.WriteMessage(websocket.TextMessage, append(b, bytes.Repeat([]byte(" "), maxMessage-len(b))...)))
	if readEvent(t, ws, "allowlist_ack").Rev != rev {
		t.Fatal("lost control generation")
	}
	setAllowlist(t, ws, gen, 2, nil, nil)
}
