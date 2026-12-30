package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type expiresAt struct{ time.Time }

func (e *expiresAt) UnmarshalJSON(value []byte) error {
	if len(value) > 0 && value[0] == '"' {
		return e.Time.UnmarshalJSON(value)
	}
	ms, err := strconv.ParseInt(string(value), 10, 64)
	if err != nil {
		return err
	}
	e.Time = time.UnixMilli(ms)
	return nil
}

type allowlistDevice struct {
	DeviceID string    `json:"deviceId"`
	Hash     string    `json:"tokenHash"`
	Expires  expiresAt `json:"expiresAt"`
}

type allowlistPairing struct {
	Hash    string    `json:"hash"`
	Expires expiresAt `json:"expiresAt"`
}

type allowlistUpdate struct {
	Type     string            `json:"type"`
	Gen      uint64            `json:"controlGen"`
	Revision *uint64           `json:"revision"`
	Devices  []allowlistDevice `json:"devices"`
	Pairing  *allowlistPairing `json:"pairing"`
}

type tokenEntry struct {
	hash   [32]byte
	expiry time.Time
}

type control struct {
	peer     *peer
	gen      uint64
	revision uint64
	ready    bool
	devices  map[string]tokenEntry
	pairing  *tokenEntry
}

type macState struct {
	id       string
	turn     turnState
	control  *control
	budget   *memoryBudget
	pairs    map[string]*pair
	byDevice map[string]map[*pair]struct{}
}

type pair struct {
	// Lifecycle changes take hub.mu then route. Readers never need hub.mu
	// to queue data. first is owned exclusively by route.
	route   sync.Mutex
	id      string
	device  string
	kind    string
	gen     uint64
	client  *peer
	mac     *peer
	timer   *time.Timer
	first   *packet
	budget  *memoryBudget
	closing *closeReason
	claim   bool
}

type hub struct {
	tcp             *limitListener
	v2              *uplink
	mu              sync.Mutex
	cfg             *config
	macs            map[string]*macState
	gen             uint64
	global          memoryBudget
	controlBytes    memoryBudget
	limiter         ipLimiter
	stopping        bool
	handlers        sync.WaitGroup
	timers          sync.WaitGroup
	done            chan struct{}
	pendingTimeout  time.Duration
	pairingGrace    time.Duration
	pingInterval    time.Duration
	controlDeadline time.Duration
}

func newHub(cfg *config) *hub {
	h := &hub{cfg: cfg, macs: map[string]*macState{}, global: memoryBudget{limit: cfg.Limits.GlobalBytes},
		controlBytes: memoryBudget{limit: cfg.Limits.controlBytes()},
		done:         make(chan struct{}), pendingTimeout: 8 * time.Second, pairingGrace: 5 * time.Second,
		pingInterval: 15 * time.Second, controlDeadline: 35 * time.Second}
	if cfg.Uplink.Enabled {
		h.v2 = newUplink(h, cfg.Uplink)
	}
	for id := range cfg.secrets {
		h.macs[id] = newMac(id, cfg.Limits)
	}
	return h
}

func newMac(id string, l limits) *macState {
	return &macState{id: id, budget: &memoryBudget{limit: l.ServerBytes}, pairs: map[string]*pair{},
		byDevice: map[string]map[*pair]struct{}{}}
}

var connectionIDPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

func shortID(value string) string {
	if !connectionIDPattern.MatchString(value) {
		return "invalid"
	}
	return value[:8]
}

func claimRejectReason(err error, mac *macState, gen uint64, p *pair) string {
	switch {
	case err != nil:
		return "bad_gen"
	case mac.control == nil:
		return "no_control"
	case mac.control.gen != gen:
		return "control_gen_mismatch"
	case p == nil:
		return "pair_missing"
	case p.gen != gen:
		return "pair_gen_mismatch"
	case p.client == nil:
		return "client_not_ready"
	case p.mac != nil || p.claim:
		return "already_claimed"
	default:
		return "unknown"
	}
}

func upgradeErrorClass(err error) string {
	if errors.Is(err, context.DeadlineExceeded) {
		return "timeout"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "timeout"
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return "eof"
	}
	var handshakeErr websocket.HandshakeError
	if errors.As(err, &handshakeErr) {
		return "bad_handshake"
	}
	if errors.Is(err, net.ErrClosed) {
		return "closed"
	}
	return "upgrade_error"
}

func (h *hub) reload(cfg *config) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.stopping {
		return errors.New("relay shutting down")
	}
	// Listener and memory bounds are set at startup. Proxy trust, request rate
	// and Mac/TURN credentials can be rolled over on a running instance.
	// Keep TURN leases and rate windows for retained server IDs.
	oldLimits, newLimits := h.cfg.Limits, cfg.Limits
	oldLimits.IPPerMinute = newLimits.IPPerMinute
	oldLimits.Clients = newLimits.Clients
	oldLimits.PerDevice = newLimits.PerDevice
	if !reflect.DeepEqual(cfg.APNS, h.cfg.APNS) {
		return errors.New("APNs changes require a restart")
	}
	if cfg.Uplink != h.cfg.Uplink || cfg.ListenAddr != h.cfg.ListenAddr || !reflect.DeepEqual(cfg.TLS, h.cfg.TLS) || oldLimits != newLimits {
		return errors.New("listener, TLS or resource changes require a restart")
	}
	for id, state := range h.macs {
		expected, exists := cfg.secrets[id]
		if !exists || expected != h.cfg.secrets[id] {
			h.dropControl(state, revoked, macGone)
		} else if state.control != nil && cap(state.control.peer.queue) < controlQueueSize(newLimits.Clients) {
			h.dropControl(state, macGone, macGone)
		}
		if !exists {
			delete(h.macs, id)
		}
	}
	for id := range cfg.secrets {
		if h.macs[id] == nil {
			h.macs[id] = newMac(id, cfg.Limits)
		}
	}
	if h.tcp != nil {
		h.tcp.updateTrust(cfg)
	}
	h.cfg = cfg
	return nil
}

func (h *hub) shutdown(ctx context.Context) error {
	h.mu.Lock()
	if !h.stopping {
		h.stopping = true
		for _, mac := range h.macs {
			h.dropControl(mac, goingAway, goingAway)
		}
		if h.v2 != nil {
			h.v2.stop()
		}
		go func() {
			h.handlers.Wait()
			h.timers.Wait()
			if h.v2 != nil {
				h.v2.finish()
			}
			close(h.done)
		}()
	}
	h.mu.Unlock()
	select {
	case <-h.done:
		return nil
	case <-ctx.Done():
		if h.v2 != nil {
			h.v2.forceClose()
		}
		return ctx.Err()
	}
}

var upgrader = websocket.Upgrader{
	HandshakeTimeout: 5 * time.Second,
	// Origin is rejected before authentication and allocation.
	CheckOrigin: func(r *http.Request) bool { return len(r.Header.Values("Origin")) == 0 },
}

func (h *hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	if h.stopping {
		h.mu.Unlock()
		if h.v2 != nil {
			w.Header().Set("Retry-After", "1")
		}
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	h.handlers.Add(1)
	turnEnabled := h.cfg.TURN.Enabled
	h.mu.Unlock()
	defer h.handlers.Done()
	if _, exists := r.Header["Origin"]; exists {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if turnEnabled && strings.HasPrefix(r.URL.Path, "/v1/turn/") {
		h.serveTURN(w, r)
		return
	}
	if h.v2 != nil && r.URL.Path != "/ws" {
		h.v2.serve(w, r)
		return
	}
	if r.URL.Path != "/ws" || r.Method != "GET" {
		http.NotFound(w, r)
		return
	}
	query := r.URL.Query()
	id, role, kind := query.Get("serverId"), query.Get("role"), query.Get("kind")
	cid := query.Get("connectionId")
	probe := role == "probe"
	if query.Get("v") != "1" || !identifier.MatchString(id) ||
		(probe && (cid != "" || query.Has("controlGen") || kind != "")) ||
		(role == "client" && (cid != "" || query.Has("controlGen") || !validKind(kind))) ||
		(role == "server" && (kind != "" || (cid == "") == query.Has("controlGen"))) ||
		(role != "client" && role != "server" && !probe) {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	h.mu.Lock()
	cfg, mac := h.cfg, h.macs[id]
	expected, known := cfg.secrets[id]
	serverAuthorized := (role == "server" || probe) && known && authorized(r.Header.Get("Authorization"), expected)
	now := time.Now()
	if !serverAuthorized && !h.limiter.allow(cfg.clientIP(r), now, cfg.Limits.IPPerMinute) {
		h.mu.Unlock()
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	if h.stopping {
		h.mu.Unlock()
		w.WriteHeader(http.StatusServiceUnavailable)
		return
	}
	if !known {
		h.mu.Unlock()
		w.WriteHeader(http.StatusNotFound)
		return
	}
	if role == "server" || probe {
		if !serverAuthorized {
			h.mu.Unlock()
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if probe {
			h.mu.Unlock()
			ws, err := upgrader.Upgrade(w, r, nil)
			if err == nil {
				defer ws.Close()
				_ = ws.SetWriteDeadline(time.Now().Add(time.Second))
				if ws.WriteJSON(map[string]any{"type": "hello_ack", "controlGen": 0}) == nil {
					_ = writeClose(ws, closed)
				}
			}
			return
		}
		if cid == "" {
			h.mu.Unlock()
			h.serveControl(w, r, id, mac, expected, cfg.Limits.WSBytes)
			return
		}
		gen, err := strconv.ParseUint(query.Get("controlGen"), 10, 64)
		p := mac.pairs[cid]
		if err != nil || mac.control == nil || mac.control.gen != gen || p == nil ||
			p.gen != gen || p.client == nil || p.mac != nil || p.claim {
			reason := claimRejectReason(err, mac, gen, p)
			var activeGen uint64
			if mac.control != nil {
				activeGen = mac.control.gen
			}
			h.mu.Unlock()
			log.Printf("relay claim rejected: server=%s conn=%s gen=%d active_gen=%d reason=%s",
				id, shortID(cid), gen, activeGen, reason)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		p.claim = true
		h.mu.Unlock()
		h.serveMacData(w, r, mac, p, cfg.Limits.WSBytes)
		return
	}

	switch {
	case mac.control == nil:
		h.mu.Unlock()
		rejectClient(w, r, macOffline)
		return
	case !mac.control.ready:
		h.mu.Unlock()
		rejectClient(w, r, allowlistNotReady)
		return
	}
	device := lookupToken(mac.control, r.Header.Get("X-Moshi-Access"), now)
	if device == "" {
		h.mu.Unlock()
		rejectClient(w, r, revoked)
		return
	}
	if len(mac.pairs) >= cfg.Limits.Clients || len(mac.byDevice[device]) >= cfg.Limits.PerDevice {
		h.mu.Unlock()
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	random := make([]byte, 16)
	if _, err := rand.Read(random); err != nil {
		h.mu.Unlock()
		w.WriteHeader(http.StatusInternalServerError)
		return
	}
	p := &pair{id: hex.EncodeToString(random), device: device, kind: kind, gen: mac.control.gen,
		budget: &memoryBudget{limit: cfg.Limits.PairBytes}}
	mac.pairs[p.id] = p
	if mac.byDevice[device] == nil {
		mac.byDevice[device] = map[*pair]struct{}{}
	}
	mac.byDevice[device][p] = struct{}{}
	h.mu.Unlock()
	h.serveClient(w, r, mac, p, cfg.Limits.WSBytes)
}

func rejectClient(w http.ResponseWriter, r *http.Request, reason closeReason) {
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer ws.Close()
	_ = writeClose(ws, reason)
}

func validKind(kind string) bool {
	return kind == "interactive" || kind == "bulk" || kind == "video"
}

func lookupToken(c *control, token string, now time.Time) string {
	if token == "" {
		return ""
	}
	digest := sha256.Sum256([]byte(token))
	match := ""
	for id, entry := range c.devices {
		if subtle.ConstantTimeCompare(digest[:], entry.hash[:]) == 1 && now.Before(entry.expiry) {
			match = id
		}
	}
	if c.pairing != nil && subtle.ConstantTimeCompare(digest[:], c.pairing.hash[:]) == 1 && now.Before(c.pairing.expiry) {
		match = "pairing"
	}
	return match
}

func controlMessage(p *peer, value any) bool {
	payload, err := json.Marshal(value)
	return err == nil && p.enqueue(outgoing{messageType: websocket.TextMessage, payload: payload})
}

func (h *hub) serveControl(w http.ResponseWriter, r *http.Request, id string, mac *macState, secret [32]byte, limit int64) {
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	h.mu.Lock()
	p := newPeer(ws, "control", limit, controlQueueSize(h.cfg.Limits.Clients))
	c := &control{peer: p}
	switch {
	case h.stopping:
		p.close(goingAway)
	case h.macs[id] != mac || h.cfg.secrets[id] != secret:
		p.close(revoked)
	default:
		h.dropControl(mac, macGone, macGone)
		h.gen++
		c.gen = h.gen
		mac.control = c
		controlMessage(p, map[string]any{"type": "hello_ack", "controlGen": c.gen})
	}
	h.mu.Unlock()
	go p.runWriter(true, h.pingInterval)
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(h.controlDeadline)) })
	_ = ws.SetReadDeadline(time.Now().Add(h.controlDeadline))
	reason := h.readControl(mac, c, limit)
	h.mu.Lock()
	if mac.control == c {
		h.dropControl(mac, reason, macGone)
	} else {
		p.close(reason)
	}
	h.mu.Unlock()
	p.wait()
}

func (h *hub) readControl(mac *macState, c *control, limit int64) closeReason {
	// A replaced generation may still be unwinding its last read. Never
	// borrow its credit or compete with a congested data connection.
	budgets := [3]*memoryBudget{&h.controlBytes, {limit: limit}}
	for {
		kind, reader, err := c.peer.ws.NextReader()
		if err != nil {
			return readReason(err)
		}
		if kind != websocket.TextMessage {
			return protocol
		}
		payload, err := readPacket(reader, limit, budgets)
		if err != nil {
			return readReason(err)
		}
		var update allowlistUpdate
		decoder := json.NewDecoder(payload.reader())
		decoder.DisallowUnknownFields()
		parseErr := decoder.Decode(&update)
		trailing := decoder.Decode(new(any))
		payload.release()
		if parseErr != nil || trailing != io.EOF {
			return protocol
		}
		if reason := h.applyAllowlist(mac, c, update); reason != nil {
			return *reason
		}
	}
}

func (h *hub) applyAllowlist(mac *macState, c *control, update allowlistUpdate) *closeReason {
	if update.Type != "allowlist_set" || update.Gen != c.gen || update.Revision == nil || update.Devices == nil {
		return &protocol
	}
	devices := make(map[string]tokenEntry, len(update.Devices))
	hashes := make(map[[32]byte]bool, len(update.Devices))
	for _, device := range update.Devices {
		hash, ok := parseHash(device.Hash)
		if !ok || !identifier.MatchString(device.DeviceID) || device.DeviceID == "pairing" ||
			device.Expires.IsZero() || hashes[hash] {
			return &protocol
		}
		if _, duplicate := devices[device.DeviceID]; duplicate {
			return &protocol
		}
		hashes[hash] = true
		devices[device.DeviceID] = tokenEntry{hash, device.Expires.Time}
	}
	var pairing *tokenEntry
	if update.Pairing != nil {
		hash, ok := parseHash(update.Pairing.Hash)
		if !ok || update.Pairing.Expires.IsZero() || hashes[hash] {
			return &protocol
		}
		pairing = &tokenEntry{hash, update.Pairing.Expires.Time}
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	if mac.control != c {
		return &macGone
	}
	if c.ready && *update.Revision <= c.revision {
		return &protocol
	}
	now := time.Now()
	for id, previous := range c.devices {
		if next, kept := devices[id]; !kept || next.hash != previous.hash || !now.Before(next.expiry) {
			for p := range mac.byDevice[id] {
				h.dropPair(mac, p, revoked)
			}
		}
	}
	if c.pairing != nil && (pairing == nil || pairing.hash != c.pairing.hash || !now.Before(pairing.expiry)) {
		for p := range mac.byDevice["pairing"] {
			if p.mac == nil {
				h.dropPair(mac, p, revoked)
			} else if p.timer == nil {
				h.schedulePairClose(mac, p, h.pairingGrace, pairingComplete)
			}
		}
	}
	c.devices, c.pairing, c.revision, c.ready = devices, pairing, *update.Revision, true
	if !controlMessage(c.peer, map[string]any{"type": "allowlist_ack", "controlGen": c.gen, "revision": update.Revision}) {
		return &overload
	}
	return nil
}

func (h *hub) dropControl(mac *macState, controlReason, pairReason closeReason) {
	if mac.control != nil {
		mac.control.peer.close(controlReason)
		mac.control = nil
	}
	for _, p := range mac.pairs {
		h.dropPair(mac, p, pairReason)
	}
}

func (h *hub) dropPair(mac *macState, p *pair, reason closeReason) {
	if p.closing != nil {
		return
	}
	p.route.Lock()
	defer p.route.Unlock()
	p.closing = &reason
	delete(mac.pairs, p.id)
	delete(mac.byDevice[p.device], p)
	if len(mac.byDevice[p.device]) == 0 {
		delete(mac.byDevice, p.device)
	}
	h.stopPairTimer(p)
	if p.first != nil {
		p.first.release()
		p.first = nil
	}
	p.client.close(reason)
	p.mac.close(reason)
}

func (h *hub) stopPairTimer(p *pair) {
	if p.timer != nil {
		if p.timer.Stop() {
			h.timers.Done()
		}
		p.timer = nil
	}
}

func (h *hub) schedulePairClose(mac *macState, p *pair, delay time.Duration, reason closeReason) {
	h.timers.Add(1)
	var timer *time.Timer
	timer = time.AfterFunc(delay, func() {
		defer h.timers.Done()
		var logTimeout bool
		var serverID, connID, kind string
		var gen uint64
		var claimed bool
		h.mu.Lock()
		if p.timer == timer {
			p.timer = nil
			if reason == unclaimed && p.closing == nil {
				logTimeout = true
				serverID, connID, kind, gen, claimed = mac.id, shortID(p.id), p.kind, p.gen, p.claim
			}
			h.dropPair(mac, p, reason)
		}
		h.mu.Unlock()
		if logTimeout {
			log.Printf("relay pair timed out (4504): server=%s conn=%s kind=%s gen=%d claimed=%t",
				serverID, connID, kind, gen, claimed)
		}
	})
	p.timer = timer
}

func (h *hub) serveClient(w http.ResponseWriter, r *http.Request, mac *macState, p *pair, limit int64) {
	ws, err := upgrader.Upgrade(w, r, nil)
	var overloaded bool
	var serverID, connID, kind string
	var gen uint64
	h.mu.Lock()
	if err != nil {
		h.dropPair(mac, p, closed)
		h.mu.Unlock()
		return
	}
	client := newPeer(ws, p.kind, limit, dataQueueSize)
	p.client = client
	if p.closing != nil {
		client.close(*p.closing)
	} else if !controlMessage(mac.control.peer, map[string]any{
		"type": "connected", "connectionId": p.id, "controlGen": p.gen, "kind": p.kind, "deviceId": p.device,
	}) {
		overloaded = true
		serverID, connID, kind, gen = mac.id, shortID(p.id), p.kind, p.gen
		h.dropPair(mac, p, overload)
	} else {
		h.schedulePairClose(mac, p, h.pendingTimeout, unclaimed)
	}
	h.mu.Unlock()
	if overloaded {
		log.Printf("relay control queue overloaded: server=%s conn=%s kind=%s gen=%d",
			serverID, connID, kind, gen)
	}
	h.runData(mac, p, client, true, limit)
}

func (h *hub) serveMacData(w http.ResponseWriter, r *http.Request, mac *macState, p *pair, limit int64) {
	ws, err := upgrader.Upgrade(w, r, nil)
	h.mu.Lock()
	p.claim = false
	if err != nil {
		serverID, connID, kind, gen := mac.id, shortID(p.id), p.kind, p.gen
		h.mu.Unlock()
		log.Printf("relay mac data upgrade failed: server=%s conn=%s kind=%s gen=%d reason=%s",
			serverID, connID, kind, gen, upgradeErrorClass(err))
		return
	}
	server := newPeer(ws, p.kind, limit, dataQueueSize)
	p.route.Lock()
	p.mac = server
	if p.closing != nil {
		server.close(*p.closing)
	} else {
		h.stopPairTimer(p)
		if p.first != nil && server.enqueue(outgoing{data: p.first}) {
			p.first = nil
		}
	}
	p.route.Unlock()
	h.mu.Unlock()
	h.runData(mac, p, server, false, limit)
}

func (h *hub) runData(mac *macState, p *pair, source *peer, fromClient bool, limit int64) {
	go source.runWriter(false, 0)
	reason := h.readData(mac, p, source, fromClient, limit)
	h.mu.Lock()
	h.dropPair(mac, p, reason)
	h.mu.Unlock()
	source.wait()
}

func (h *hub) readData(mac *macState, p *pair, source *peer, fromClient bool, limit int64) closeReason {
	budgets := [3]*memoryBudget{&h.global, mac.budget, p.budget}
	firstClientMessage := fromClient
	for {
		kind, reader, err := source.ws.NextReader()
		if err != nil {
			var closeError *websocket.CloseError
			if !fromClient && errors.As(err, &closeError) && closeError.Code == revoked.code {
				return revoked
			}
			return readReason(err)
		}
		if kind != websocket.BinaryMessage {
			return protocol
		}
		if fromClient && !firstClientMessage {
			p.route.Lock()
			pending := p.first != nil
			p.route.Unlock()
			if pending {
				return protocol
			}
		}
		messageLimit := limit
		if firstClientMessage {
			messageLimit = min(limit, pendingBytes)
			firstClientMessage = false
		}
		payload, err := readPacket(reader, messageLimit, budgets)
		if err != nil {
			return readReason(err)
		}
		p.route.Lock()
		if p.closing != nil {
			p.route.Unlock()
			payload.release()
			return closed
		}
		target := p.client
		if fromClient {
			target = p.mac
		}
		if target == nil {
			p.first = payload
		} else if !target.enqueue(outgoing{data: payload}) {
			p.route.Unlock()
			payload.release()
			return overload
		}
		p.route.Unlock()
	}
}
