package main

import (
	"bytes"
	"context"
	"fmt"
	"math/rand/v2"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func sendFin(t *testing.T, ws *websocket.Conn) {
	t.Helper()
	check(t, ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(1000, ""), time.Now().Add(time.Second)))
}

func waitPairCount(t *testing.T, h *hub, want int) {
	t.Helper()
	waitFor(t, 2*time.Second, func() bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return len(h.v2.pairs) == want
	})
}

func TestV2BurstAndHalfClose(t *testing.T) {
	for _, frames := range []int{64, 1000} {
		t.Run(fmt.Sprint(frames), func(t *testing.T) {
			f := newV2Fixture(t, func(c *config) { c.Limits.PairBytes = int64(frames) * 4096 })
			ctrl, _ := f.control("A")
			client, host := f.pair(ctrl)
			frame := func(i int) []byte { return []byte(fmt.Sprintf("last-%04d", i)) }
			for i := range frames {
				writeBinary(t, client, frame(i))
			}
			sendFin(t, client)
			waitFor(t, 2*time.Second, func() bool {
				f.h.mu.Lock()
				defer f.h.mu.Unlock()
				for _, p := range f.h.v2.pairs {
					return p.halfClosed && cap(p.host.queue) == frames+1 && p.client.timeout == 20*time.Second && p.host.ws.wait == 20*time.Second
				}
				return false
			})
			// The first close must neither discard pending frames nor
			// disable writes from the other side.
			tail := bytes.Repeat([]byte("tail"), 16000)
			done := make(chan error, 1)
			go func() {
				err := host.WriteMessage(websocket.BinaryMessage, tail)
				if err == nil {
					err = host.WriteControl(websocket.CloseMessage, nil, time.Now().Add(time.Second))
				}
				done <- err
			}()
			for i := range frames {
				assertBinary(t, host, frame(i))
			}
			assertBinary(t, client, tail)
			check(t, <-done)
			assertClose(t, client, 1000)
			assertClose(t, host, 1000)
			waitPairCount(t, f.h, 0)
		})
	}
}

func TestV2QueueChargedUntilConsumed(t *testing.T) {
	if dataSlots(65535) != 64 {
		t.Fatal("minimum queue slots")
	}
	for _, frames := range []int{64, 1000} {
		limit := int64(frames) * 4096
		budget := &memoryBudget{limit: limit}
		queue := &peer{queue: make(chan outgoing, dataSlots(limit))}
		h := new(hub)
		for i := range frames {
			p, err := readPacket(bytes.NewReader([]byte{byte(i)}), maxMessage, [3]*memoryBudget{budget})
			check(t, err)
			h.mu.Lock()
			ok := queue.enqueue(outgoing{data: p})
			h.mu.Unlock()
			if !ok || p.charged != 256 || cap(*p.chunks[0]) != 256 || budget.used != int64(i+1)*256 {
				t.Fatalf("frame %d, %d bytes", i, budget.used)
			}
		}
		if budget.reserve(limit - int64(frames)*256 + 1) {
			t.Fatal("capacity returned early")
		}
		for range frames {
			(<-queue.queue).data.release()
		}
		if budget.used != 0 {
			t.Fatal("budget leaked")
		}
	}
}

func TestV2PendingAndPairLimits(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.Uplink.MaxPairsHost = 1; c.Uplink.MaxPairsClient = 1 })
	ctrl, gen := f.control("A")
	path := "/ws/v2/dial?hostId=" + f.id
	for _, tc := range []struct {
		query   string
		timeout time.Duration
	}{{"", 15 * time.Second}, {"&timeoutSec=99", 15 * time.Second}, {"&timeoutSec=1", time.Second}} {
		d, err := dialTimeout(httptest.NewRequest("GET", path+tc.query, nil))
		if err != nil || d != tc.timeout {
			t.Fatalf("%v %s", err, d)
		}
	}
	logs := captureRelayLogs(t)
	f.ws(path+"&timeoutSec=0", f.token, 400)
	client := f.ws(path+"&timeoutSec=1", f.token, 101)
	event := readEvent(t, ctrl, "dial_request")
	if event.Gen != gen || event.ID == "" {
		t.Fatal(event)
	}
	f.dial(429)
	assertClose(t, client, 4504)
	waitFor(t, time.Second, func() bool {
		return strings.Contains(logs.String(), "uplink tunnel timed out (4504)")
	})
	if count := strings.Count(logs.String(), "conn="+shortID(event.ID)); count != 1 {
		t.Fatalf("expected 1 timeout log for %s, got %d:\n%s", shortID(event.ID), count, logs.String())
	}
	f.accept(event, 404)
	client = f.dial(101)
	writeBinary(t, client, []byte("early frame"))
	event = readEvent(t, ctrl, "dial_request")
	bad := event
	bad.Gen++
	f.accept(bad, 404)
	host := f.accept(event, 101)
	f.accept(event, 404)
	assertBinary(t, host, []byte("early frame"))
	f.dial(429)
	f.api("DELETE", "hosts/"+f.id, f.token, nil, 204)
}

func TestV2DataReservationsProtectControlEventsAndV1(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.Limits.TCP = 16 })
	ctrl, _ := f.control("A")
	var active []*websocket.Conn
	for range 5 {
		c, h := f.pair(ctrl)
		active = append(active, c, h)
	}
	f.dial(429)
	f.id = f.register("other")
	f.control("A")
	sub := f.ws("/ws/v2/client/events", f.token, 101)
	eventV2(t, sub, "hosts_snapshot")
	v1 := f.ws("/ws?v=1&role=server&serverId=a", "secret-a", 101)
	readEvent(t, v1, "hello_ack")
	f.api("DELETE", "clients/"+f.client, f.token, nil, 204)
	for _, conn := range active {
		assertClose(t, conn, 4401)
	}
}

func TestV2AuthRatesAndHeartbeat(t *testing.T) {
	cfg, _ := v2Config(t)
	cfg.Uplink.ReconnectRate = 1
	cfg.Uplink.DialRate = 1
	_, key, err := initSpace(cfg.Uplink, "one")
	check(t, err)
	f := startV2(t, cfg, key, func(h *hub) {
		if h.controlDeadline != 35*time.Second || h.pingInterval != 15*time.Second {
			t.Error("incorrect heartbeat defaults")
		}
		h.controlDeadline = 400 * time.Millisecond
		h.pingInterval = 30 * time.Millisecond
	})
	_, f.token, err = f.h.v2.store.enroll(t.Context(), key, "mac", "mac")
	check(t, err)
	f.id = f.register("one")
	ctrl, _ := f.control("A")
	f.ws("/ws/v2/host/control?hostId="+f.id+"&bootInstanceId=A", "secret", 429)
	sub := f.ws("/ws/v2/client/events", f.token, 101)
	eventV2(t, sub, "hosts_snapshot")
	f.ws("/ws/v2/client/events", f.token, 429)
	client, host := f.pair(ctrl)
	f.dial(429)
	sendFin(t, client)
	sendFin(t, host)
	var wg sync.WaitGroup
	for _, ws := range []*websocket.Conn{ctrl, sub} {
		wg.Go(func() {
			count := 0
			ws.SetPingHandler(func(string) error { count++; return nil })
			_ = ws.SetReadDeadline(time.Now().Add(2 * time.Second))
			for {
				_, _, err := ws.ReadMessage()
				if err != nil {
					if count < 1 || !websocket.IsCloseError(err, 1000) {
						t.Errorf("pings=%d: %v", count, err)
					}
					return
				}
			}
		})
	}
	wg.Wait()
}

func TestV2Shutdown(t *testing.T) {
	for _, force := range []bool{false, true} {
		t.Run(fmt.Sprintf("force=%t", force), func(t *testing.T) {
			f := newV2Fixture(t, func(c *config) { c.Uplink.DrainSec = 1 })
			ctrl, _ := f.control("A")
			client, host := f.pair(ctrl)
			writeBinary(t, client, []byte("ready"))
			assertBinary(t, host, []byte("ready"))
			pending := f.dial(101)
			readEvent(t, ctrl, "dial_request")
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			done := make(chan error, 1)
			start := time.Now()
			go func() { done <- f.h.shutdown(ctx) }()
			assertClose(t, pending, 1001)
			f.dial(503)
			f.api("POST", "clients/enroll", f.key, nil, 503)
			writeBinary(t, host, []byte("draining"))
			assertBinary(t, client, []byte("draining"))
			if force {
				assertClose(t, host, 1001)
				if elapsed := time.Since(start); elapsed < time.Second || elapsed > 2*time.Second {
					t.Fatal(elapsed)
				}
			} else {
				sendFin(t, host)
				sendFin(t, client)
				assertClose(t, client, 1000)
			}
			check(t, <-done)
			waitPairCount(t, f.h, 0)
		})
	}
}

func TestV2SameNATRestart(t *testing.T) {
	for _, mode := range []string{"self-signed", "behind-proxy"} {
		t.Run(mode, func(t *testing.T) {
			cfg, _ := v2Config(t)
			cfg.TLS.Mode = mode
			if mode == "behind-proxy" {
				cfg.Limits.TCPPerIP = 1
			} else {
				cfg.TLS.PublicIPs = []string{"127.0.0.1"}
			}
			check(t, cfg.validate())
			if mode == "self-signed" {
				_, _, err := relayTLS(cfg, false)
				check(t, err)
			}
			_, key, err := initSpace(cfg.Uplink, "nat")
			check(t, err)
			var paths, tokens, types []string
			s := openTestStore(t, cfg.Uplink)
			var client string
			for i := range 4 {
				id, token, err := s.enroll(t.Context(), key, "mac", fmt.Sprint(i))
				check(t, err)
				client = id
				paths = append(paths, "/ws/v2/client/events")
				tokens = append(tokens, token)
				types = append(types, "hosts_snapshot")
			}
			for i := range 50 {
				join, _, err := s.issueJoin(t.Context(), client)
				check(t, err)
				id, err := s.register(t.Context(), join, "host", fmt.Sprint(i), digest("secret"))
				check(t, err)
				paths = append(paths, "/ws/v2/host/control?hostId="+id+"&bootInstanceId=boot")
				tokens = append(tokens, "secret")
				types = append(types, "hello_ack")
			}
			check(t, s.db.Close())
			for attempt := range 2 {
				t.Run(fmt.Sprintf("start%d", attempt), func(t *testing.T) {
					f := startV2(t, cfg, key, nil)
					var wg sync.WaitGroup
					for i, path := range paths {
						wg.Go(func() {
							if attempt > 0 {
								time.Sleep(rand.N(500 * time.Millisecond))
							}
							ws, res, err := f.dialer.Dial(f.url+path, map[string][]string{"Authorization": {"Bearer " + tokens[i]}})
							if err != nil {
								t.Errorf("connect %s: %v %v", path, err, res)
								return
							}
							t.Cleanup(func() { ws.Close() })
							_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
							var first controlEvent
							if err = ws.ReadJSON(&first); err != nil || first.Type != types[i] {
								t.Errorf("%s: %v %v", path, first, err)
							}
						})
					}
					wg.Wait()
					f.h.mu.Lock()
					defer f.h.mu.Unlock()
					if len(f.h.v2.hosts) != 50 || len(f.h.v2.events) != 4 || len(f.h.tcp.slots) != 54 {
						t.Fatal("incomplete NAT group")
					}
				})
			}
		})
	}
}

func TestV2DefaultBudgetBackpressureAndRevocation(t *testing.T) {
	f := newV2Fixture(t, nil)
	control, _ := f.control("main")
	client, host := f.pair(control)
	frame := bytes.Repeat([]byte{0x04, 0x01}, 1024)
	write := func(stop chan error) {
		for range 1000 {
			if err := client.WriteMessage(websocket.BinaryMessage, frame); err != nil {
				stop <- err
				return
			}
		}
		stop <- nil
	}
	waitFull := func() {
		t.Helper()
		waitFor(t, 2*time.Second, func() bool {
			f.h.mu.Lock()
			defer f.h.mu.Unlock()
			for _, p := range f.h.v2.pairs {
				b := p.budgets[2]
				b.mu.Lock()
				defer b.mu.Unlock()
				return b.used == 256<<10 && b.notify != nil && cap(p.host.queue) == 65
			}
			return false
		})
	}
	done := make(chan error, 1)
	go write(done)
	waitFull()
	for range 1000 {
		assertBinary(t, host, frame)
	}
	check(t, <-done)
	go write(done)
	waitFull()
	f.api("DELETE", "hosts/"+f.id, f.token, nil, 204)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("blocked writer survived revocation")
	}
	waitFor(t, 2*time.Second, func() bool {
		f.h.global.mu.Lock()
		defer f.h.global.mu.Unlock()
		return f.h.global.used == 0
	})
}

func TestV2HalfCloseDeadline(t *testing.T) {
	f := newV2Fixture(t, nil)
	control, _ := f.control("main")
	client, host := f.pair(control)
	writeBinary(t, client, []byte("last"))
	start := time.Now()
	check(t, client.Close())
	assertBinary(t, host, []byte("last"))
	assertClose(t, host, 1000)
	if elapsed := time.Since(start); elapsed < 5*time.Second || elapsed > 6*time.Second {
		t.Fatal(elapsed)
	}
	waitPairCount(t, f.h, 0)
}

func TestV2SpaceLimits(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.Uplink.MaxPairsSpace = 1; c.Uplink.SpaceControlRate = 2; c.Uplink.SpaceDialRate = 2 })
	first, _ := f.control("main")
	c, h := f.pair(first)
	f.id = f.register("other")
	f.control("other")
	f.ws("/ws/v2/client/events", f.token, 429)
	f.dial(429)
	sendFin(t, c)
	sendFin(t, h)
	waitPairCount(t, f.h, 0)
	// The space-wide dial window still applies once capacity is free.
	f.dial(429)
}

func TestV2GlobalBudgetLeavesV1Headroom(t *testing.T) {
	budget := &memoryBudget{limit: 8 * 4096}
	layers := [3]*memoryBudget{budget}
	if !budget.reserve(7 * 4096) {
		t.Fatal("could not fill data share")
	}
	defer budget.release(7 * 4096)
	body := packetReader{Reader: bytes.NewReader([]byte{1}), budgetWait: 15 * time.Millisecond}
	if p, err := readPacketWithHeadroom(body, maxMessage, layers, 4096); err != errBudget || p != nil {
		t.Fatal("v2 used reserved bytes")
	}
	control, err := readPacket(bytes.NewReader([]byte("allowlist_set")), maxMessage, layers)
	check(t, err)
	if budget.used != 7*4096+256 {
		t.Fatal("v1 packet not charged")
	}
	control.release()
	if budget.used != 7*4096 {
		t.Fatal("miscounted global budget")
	}
}

func TestSmallPacketsBackpressureLeavesBarrierSlot(t *testing.T) {
	size := dataSlots(256 << 10)
	dst := &peer{ws: peerSocket{wait: time.Second}, queue: make(chan outgoing, size),
		dataSlots: make(chan struct{}, size-1), stop: make(chan struct{})}
	budget := &memoryBudget{limit: 256 << 10}
	makePacket := func() *packet {
		body, err := readPacket(bytes.NewReader(make([]byte, 128)), maxMessage, [3]*memoryBudget{budget})
		check(t, err)
		return body
	}
	for range size - 1 {
		if !dst.enqueueData(makePacket()) {
			t.Fatal("data rejected early")
		}
	}
	small := makePacket()
	done := make(chan bool, 1)
	go func() { done <- dst.enqueueData(small) }()
	select {
	case <-done:
		t.Fatal("reader did not wait for a queue slot")
	case <-time.After(20 * time.Millisecond):
	}
	item := <-dst.queue
	dst.dequeued(item)
	item.data.release()
	if !<-done {
		t.Fatal("reader failed to resume")
	}
	if !dst.enqueue(outgoing{drained: make(chan struct{})}) {
		t.Fatal("barrier rejected")
	}
	for range size - 1 {
		item = <-dst.queue
		dst.dequeued(item)
		item.data.release()
	}
	if (<-dst.queue).drained == nil || budget.used != 0 {
		t.Fatal("lost barrier or credit")
	}
}
