package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

// gate orders durable membership changes against WS publication. Always
// acquire it before hub.mu, never do DB or socket I/O under hub.mu.
type uplink struct {
	*hub
	opts      uplinkSettings
	store     *store
	artifacts *artifactCache
	apns      *apnsSender
	topics    []string
	lock      *os.File
	gate      sync.RWMutex
	cancel    context.CancelFunc
	gcDone    chan struct{}

	// Protected by hub.mu.
	ips         ipLimiter
	downloadIPs ipLimiter
	rates       map[string]rateWindow
	pushNext    map[string]time.Time
	hosts       map[string]*presence
	events      map[string]*subscription
	pairs       map[string]*tunnel
	seq         uint64
	drain       *time.Timer
}

func newUplink(h *hub, opts uplinkSettings) *uplink {
	u := &uplink{hub: h, opts: opts, hosts: make(map[string]*presence), events: make(map[string]*subscription),
		pairs: make(map[string]*tunnel), rates: make(map[string]rateWindow),
		topics: h.cfg.APNS.Topics, pushNext: make(map[string]time.Time)}
	// The CLI deliberately shares SQLite with the live relay, but there
	// must never be two live hubs publishing different presence states.
	lock, err := os.Open(opts.InstanceMetaPath)
	if err == nil {
		err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	}
	if err == nil {
		u.store, err = openStore(opts)
	}
	if err == nil && u.store.version < 4 {
		err = u.store.migrateToV4()
	}
	if err == nil {
		_, err = u.store.db.Exec(pushAuthIndex)
	}
	if err == nil {
		u.artifacts, err = openArtifacts(opts)
	}
	if err != nil {
		if u.store != nil {
			u.store.db.Close()
			u.store = nil
		}
		if lock != nil {
			lock.Close()
		}
		log.Printf("uplink unavailable: %v", err)
		return u
	}
	u.lock = lock
	u.apns, err = newAPNSSender(h.cfg.APNS)
	if err != nil {
		log.Printf("APNs disabled: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	u.cancel, u.gcDone = cancel, make(chan struct{})
	go func() {
		defer close(u.gcDone)
		tick := time.NewTicker(min(time.Hour, time.Duration(opts.StagingSec)*time.Second))
		defer tick.Stop()
		for {
			if err := u.store.collect(ctx, time.Now()); err != nil && ctx.Err() == nil {
				log.Printf("staging GC: %v", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
		}
	}()
	return u
}

// Called once with hub.mu held. Closing control during maintenance must
// not invalidate established tunnels.
func (u *uplink) stop() {
	if u.cancel != nil {
		u.cancel()
	}
	for _, host := range u.hosts {
		host.peer.close(goingAway)
	}
	for _, sub := range u.events {
		sub.peer.close(goingAway)
	}
	for _, p := range u.pairs {
		if !p.active {
			u.drop(p, goingAway)
		}
	}
	u.drain = time.AfterFunc(time.Duration(u.opts.DrainSec)*time.Second, u.forceClose)
}

func (u *uplink) forceClose() {
	u.mu.Lock()
	defer u.mu.Unlock()
	for _, p := range u.pairs {
		u.drop(p, goingAway)
	}
}

func (u *uplink) finish() {
	u.drain.Stop()
	if u.store != nil {
		<-u.gcDone
		if u.apns != nil {
			u.apns.client.CloseIdleConnections()
		}
		u.artifacts.root.Close()
		u.store.db.Close()
		u.lock.Close()
	}
}

func respond(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if status == 429 || status == 503 {
		w.Header().Set("Retry-After", "1")
	}
	w.WriteHeader(status)
	if body != nil {
		_ = json.NewEncoder(w).Encode(body)
	}
}

func fail(w http.ResponseWriter, status int, code string) {
	respond(w, status, map[string]string{"error": code})
}

func (u *uplink) reject(w http.ResponseWriter, r *http.Request, err error) {
	switch {
	case errors.Is(err, errAuth):
		// Only failed authentication consumes the anonymous IP allowance.
		// A NAT with many valid host identities must not exhaust it.
		u.mu.Lock()
		ok := u.ips.allow(u.cfg.clientIP(r), time.Now(), u.cfg.Limits.IPPerMinute)
		u.mu.Unlock()
		if !ok {
			fail(w, 429, "rate_limited")
		} else {
			fail(w, 401, "unauthorized")
		}
	case errors.Is(err, errPaused):
		fail(w, 403, "enrollment_paused")
	case errors.Is(err, errConflict):
		fail(w, 409, "identity_conflict")
	case errors.Is(err, errCapacity):
		fail(w, 429, "capacity_exceeded")
	case errors.Is(err, errMissing):
		fail(w, 404, "not_found")
	default:
		fail(w, 503, "relay_storage_unavailable")
	}
}

func bearer(r *http.Request) string {
	if len(r.Header.Values("Authorization")) != 1 {
		return ""
	}
	v, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || strings.ContainsAny(v, " \t") {
		return ""
	}
	return v
}

type registration struct {
	Name   string          `json:"name"`
	Space  string          `json:"space_id"`
	Public string          `json:"noise_pub_key"`
	Token  string          `json:"join_token"`
	Hash   string          `json:"secret_hash"`
	Meta   json.RawMessage `json:"meta"`
}

// Keep the deadline in force through net/http's drain on early decode errors.
func boundBody(w http.ResponseWriter, r *http.Request) func() {
	rc := http.NewResponseController(w)
	deadline := time.Now().Add(10 * time.Second)
	if end, ok := r.Context().Deadline(); ok && end.Before(deadline) {
		deadline = end
	}
	if rc.SetReadDeadline(deadline) != nil {
		return func() {}
	}
	return func() {
		_ = r.Body.Close()
		_ = rc.SetReadDeadline(time.Time{})
	}
}

func decodeRegistration(w http.ResponseWriter, r *http.Request) (registration, bool) {
	defer boundBody(w, r)()
	var req registration
	limit := int64(8192)
	if r.URL.Path == "/api/v2/hosts/register" {
		limit = 12288
	}
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	d.DisallowUnknownFields()
	if d.Decode(&req) != nil || d.Decode(new(any)) != io.EOF || len(req.Name) > 128 ||
		(req.Meta != nil && r.URL.Path != "/api/v2/hosts/register") {
		return req, false
	}
	// Store a single spelling of each X25519 key for the partial indexes.
	key, ok := decode32(req.Public)
	if ok {
		req.Public = base64.StdEncoding.EncodeToString(key)
	}
	return req, ok
}

func decode32(value string) ([]byte, bool) {
	if b, ok := decodeBase64(value, 32); ok {
		return b, true
	}
	if key, ok := parseHash(value); ok && len(value) == 64 {
		return key[:], true
	}
	return nil, false
}

// Signed JSON uses a single wire spelling. Even Strict decoding ignores CR/LF.
func decodeCanonicalBase64(raw string, size int) ([]byte, bool) {
	decoded, err := base64.StdEncoding.DecodeString(raw)
	if err != nil || len(decoded) != size || base64.StdEncoding.EncodeToString(decoded) != raw {
		return nil, false
	}
	return decoded, true
}

func decodeBase64(value string, size int) ([]byte, bool) {
	if strings.ContainsAny(value, "\r\n") {
		return nil, false
	}
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.RawURLEncoding} {
		if b, err := enc.Strict().DecodeString(value); err == nil && len(b) == size {
			return b, true
		}
	}
	return nil, false
}

// The issuer verifies the HMAC. The relay only validates its encoding and
// binds the metadata to the token actually presented for consumption.
func registrationMeta(raw json.RawMessage, token string) ([]byte, bool) {
	if raw == nil {
		return nil, true
	}
	if len(raw) > 4096 || !utf8.Valid(raw) {
		return nil, false
	}
	var m struct {
		User         string   `json:"ssh_user"`
		Port         uint16   `json:"ssh_loopback_port"`
		Keys         []string `json:"ssh_host_keys"`
		Applied      *bool    `json:"auto_ssh_key_applied"`
		TokenHash    string   `json:"attest_token_hash"`
		MAC          string   `json:"attest_mac"`
		Arch         string   `json:"arch"`
		Hostname     string   `json:"hostname"`
		Capabilities []string `json:"capabilities"`
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	valid := func(s string, limit int) bool {
		return len(s) <= limit && strings.TrimSpace(s) != "" && strings.IndexFunc(s, unicode.IsControl) < 0
	}
	if d.Decode(&m) != nil || m.TokenHash != hashToken(token) || m.Port == 0 ||
		!valid(m.User, 128) || !valid(m.Arch, 64) || !valid(m.Hostname, 255) || m.Applied == nil ||
		m.Keys == nil || len(m.Keys) > 16 || m.Capabilities == nil || len(m.Capabilities) > 16 {
		return nil, false
	}
	if _, ok := decode32(m.MAC); !ok {
		return nil, false
	}
	for _, key := range m.Keys {
		if !valid(key, 2048) {
			return nil, false
		}
	}
	for _, capability := range m.Capabilities {
		if !valid(capability, 64) {
			return nil, false
		}
	}
	encoded, err := json.Marshal(m)
	return encoded, err == nil && len(encoded) <= 4096
}

func (u *uplink) serve(w http.ResponseWriter, r *http.Request) {
	path, ctx := r.URL.Path, r.Context()
	if hash, ok := strings.CutPrefix(path, "/dl/"); ok {
		u.download(w, r, hash)
		return
	}
	if path != "/healthz" && !strings.HasPrefix(path, "/api/v2/") && !strings.HasPrefix(path, "/ws/v2/") {
		http.NotFound(w, r)
		return
	}
	s := u.store
	if err := s.health(ctx); err != nil {
		u.reject(w, r, err)
		return
	}
	token := bearer(r)
	switch {
	case r.Method == "GET" && path == "/healthz":
		respond(w, 200, map[string]any{"ok": true, "uplink_v": 2, "apns_configured": u.apns != nil,
			"capabilities": []string{"artifacts_v1", "by_token_v1", "reattest_v1", "roster_v1", "oob_pair_v1", "push_v1"}})
	case path == "/healthz":
		fail(w, 405, "method_not_allowed")
	case token == "" && path != "/api/v2/hosts/register":
		u.reject(w, r, errAuth)
	case path == "/api/v2/clients/self/push-token" && (r.Method == "PUT" || r.Method == "DELETE"):
		u.pushToken(w, r, token)
	case path == "/api/v2/hosts/push-wake" && r.Method == "POST":
		u.pushWake(w, r, token)
	case strings.HasPrefix(path, "/api/v2/artifacts/"):
		u.artifactAPI(w, r, token, strings.TrimPrefix(path, "/api/v2/artifacts/"))
	case r.Method == "GET" && strings.HasPrefix(path, "/ws/v2/"):
		u.webSocket(w, r, token)
	case r.Method == "GET" && (path == "/api/v2/space/owner" || path == "/api/v2/space/roster"):
		u.readSpace(w, r, token)
	case r.Method == "POST" && path == "/api/v2/clients/enroll-with-token":
		u.enrollWithToken(w, r, token)
	case r.Method == "POST" && (path == "/api/v2/space/owner-anchor" || path == "/api/v2/space/recover-owner" || path == "/api/v2/client-enroll-tokens"),
		r.Method == "PUT" && path == "/api/v2/space/roster":
		u.ownerAPI(w, r, token)
	case r.Method == "POST" && (path == "/api/v2/clients/enroll" || path == "/api/v2/hosts/register"):
		req, ok := decodeRegistration(w, r)
		if !ok {
			fail(w, 400, "invalid_registration")
			return
		}
		// Shutdown may have started while this request was reading its body.
		u.mu.Lock()
		stopping := u.stopping
		u.mu.Unlock()
		if stopping {
			fail(w, 503, "relay_stopping")
			return
		}
		if req.Space != "" && req.Space != s.space {
			u.reject(w, r, errAuth)
			return
		}
		if path == "/api/v2/clients/enroll" {
			id, key, err := s.enroll(ctx, token, req.Name, req.Public)
			if err != nil {
				u.reject(w, r, err)
				return
			}
			respond(w, 200, map[string]string{"space_id": s.space, "client_id": id, "client_token": key})
			return
		}
		if req.Token == "" {
			req.Token = token
		}
		if _, ok := parseHash(req.Hash); !ok || strings.TrimPrefix(req.Hash, "sha256:") == hashToken("") {
			fail(w, 400, "invalid_secret_hash")
			return
		}
		meta, ok := registrationMeta(req.Meta, req.Token)
		if !ok {
			fail(w, 400, "invalid_meta")
			return
		}
		id, err := s.registerWithMeta(ctx, req.Token, req.Name, req.Public, strings.TrimPrefix(req.Hash, "sha256:"), meta)
		if err != nil {
			u.reject(w, r, err)
			return
		}
		respond(w, 200, map[string]string{"space_id": s.space, "host_id": id})
	default:
		u.clientAPI(w, r, token)
	}
}

func (u *uplink) clientAPI(w http.ResponseWriter, r *http.Request, token string) {
	ctx := r.Context()
	path := strings.TrimPrefix(r.URL.Path, "/api/v2/")
	kind, id, _ := strings.Cut(path, "/")
	s := u.store
	// Recheck the caller under the same gate as revocation. Release it
	// before writing an HTTP response to a potentially slow client.
	var result any
	status := 200
	err := func() error {
		if r.Method == "DELETE" {
			u.gate.Lock()
			defer u.gate.Unlock()
		} else {
			u.gate.RLock()
			defer u.gate.RUnlock()
		}
		client, err := s.client(ctx, token)
		if err != nil {
			return err
		}
		switch {
		case r.Method == "GET" && kind == "pairing":
			result, err = s.pairingProof(ctx, client, id)
			return err
		case r.Method == "POST" && path == "join-tokens":
			key, expiry, err := s.issueJoin(ctx, client)
			result = map[string]any{"join_token": key, "expires_at": expiry, "space_id": s.space}
			return err
		case r.Method == "GET" && path == "hosts":
			hosts, err := listHosts(ctx, s.db, 0, true, true)
			if err != nil {
				return err
			}
			u.mu.Lock()
			u.annotate(hosts)
			u.mu.Unlock()
			result = map[string]any{"hosts": hosts}
		case r.Method == "GET" && strings.HasPrefix(path, "hosts/by-token/"):
			hash := strings.TrimPrefix(path, "hosts/by-token/")
			result = map[string]bool{"found": false}
			if _, ok := parseHash(hash); !ok || len(hash) != 64 {
				return nil
			}
			host, meta, err := s.hostByToken(ctx, client, hash)
			if err != nil || host.ID == "" {
				return err
			}
			u.mu.Lock()
			host = u.withPresence(host)
			u.mu.Unlock()
			result = map[string]any{"found": true, "host": host, "meta": json.RawMessage(meta)}
		case r.Method == "GET" && path == "clients":
			clients, err := listClients(ctx, s.db, 0)
			if err != nil {
				return err
			}
			result = map[string]any{"clients": clients}
		case r.Method == "DELETE" && (kind == "clients" || kind == "hosts") && identifier.MatchString(id):
			if err := s.revoke(ctx, kind, id); err != nil {
				return err
			}
			u.mu.Lock()
			u.kick(kind, id)
			u.mu.Unlock()
			status = 204
		default:
			return errMissing
		}
		return nil
	}()
	if err != nil {
		u.reject(w, r, err)
		return
	}
	respond(w, status, result)
}
