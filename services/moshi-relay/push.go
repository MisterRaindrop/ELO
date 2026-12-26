package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
)

type apnsSender struct {
	cfg    apnsSettings
	key    *ecdsa.PrivateKey
	client *http.Client
	slots  chan struct{} // shared across all hosts and concurrent wake requests

	mu     sync.Mutex
	jwt    string
	issued time.Time
}

func newAPNSSender(cfg apnsSettings) (*apnsSender, error) {
	if cfg.KeyPath == "" && cfg.KeyID == "" && cfg.TeamID == "" {
		return nil, nil
	}
	if cfg.KeyPath == "" || cfg.KeyID == "" || cfg.TeamID == "" {
		return nil, errors.New("expected key_path, key_id and team_id")
	}
	data, err := os.ReadFile(cfg.KeyPath)
	if err != nil {
		return nil, errors.New("cannot read APNs key")
	}
	block, _ := pem.Decode(data)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("expected a PEM-encoded PKCS#8 key")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, ok := parsed.(*ecdsa.PrivateKey)
	if err != nil || !ok || key.Curve != elliptic.P256() {
		return nil, errors.New("expected a PKCS#8 ECDSA P-256 key")
	}
	protocols := new(http.Protocols)
	protocols.SetHTTP2(true)
	client := &http.Client{
		Transport:     &http.Transport{Protocols: protocols, IdleConnTimeout: 90 * time.Second, MaxIdleConnsPerHost: 8},
		Timeout:       4 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	return &apnsSender{cfg: cfg, key: key, client: client, slots: make(chan struct{}, 8)}, nil
}

func (a *apnsSender) providerToken(now time.Time) (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if age := now.Sub(a.issued); a.jwt != "" && age >= 0 && age < 45*time.Minute {
		return a.jwt, nil
	}
	header, _ := json.Marshal(map[string]string{"alg": "ES256", "kid": a.cfg.KeyID})
	claims, _ := json.Marshal(map[string]any{"iss": a.cfg.TeamID, "iat": now.Unix()})
	encode := base64.RawURLEncoding.EncodeToString
	input := encode(header) + "." + encode(claims)
	hash := sha256.Sum256([]byte(input))
	r, s, err := ecdsa.Sign(rand.Reader, a.key, hash[:])
	if err != nil {
		return "", err
	}
	// JOSE uses fixed-width, big-endian R || S, including leading zeroes.
	var sig [64]byte
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	a.jwt, a.issued = input+"."+encode(sig[:]), now
	return a.jwt, nil
}

type pushRegistration struct {
	DeviceToken string `json:"device_token"`
	Topic       string `json:"topic"`
	Environment string `json:"environment"`
}

var deviceTokenPattern = regexp.MustCompile(`^[0-9a-f]{64,256}$`)

func (p pushRegistration) valid(topics []string) bool {
	return deviceTokenPattern.MatchString(p.DeviceToken) && bundleID.MatchString(p.Topic) &&
		(len(topics) == 0 || slices.Contains(topics, p.Topic)) &&
		(p.Environment == "production" || p.Environment == "sandbox")
}

// decodeRequest disallows unknown fields and trailing JSON. Also reject case
// aliases, duplicate keys and null (especially a null target list, which Go
// would otherwise decode the same as an omitted broadcast filter).
func decodePush(raw []byte, dst any, fields ...string) bool {
	if !decodeRequest(raw, dst) {
		return false
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	if tok, _ := d.Token(); tok != json.Delim('{') {
		return false
	}
	for d.More() {
		key, _ := d.Token()
		i := slices.Index(fields, key.(string))
		var value json.RawMessage
		if i < 0 || d.Decode(&value) != nil || string(value) == "null" {
			return false
		}
		fields = slices.Delete(fields, i, i+1)
	}
	return true
}

func (u *uplink) pushToken(w http.ResponseWriter, r *http.Request, token string) {
	ctx, s := r.Context(), u.store
	id, err := s.client(ctx, token)
	if err != nil {
		u.reject(w, r, err)
		return
	}
	if r.Method == "DELETE" {
		if _, err := s.db.ExecContext(ctx, "DELETE FROM client_push_tokens WHERE client_id=?", id); err != nil {
			u.reject(w, r, err)
			return
		}
		respond(w, 204, nil)
		return
	}
	raw := readRequest(w, r, 4096)
	if raw == nil {
		return
	}
	var p pushRegistration
	if !decodePush(raw, &p, "device_token", "topic", "environment") || !p.valid(u.topics) {
		fail(w, 400, "invalid_push_token")
		return
	}
	// Recheck membership in the write itself: a slow PUT must never recreate
	// a registration after a concurrent client revocation has committed.
	err = s.db.QueryRowContext(ctx, `INSERT INTO client_push_tokens
		(client_id,space_id,device_token,topic,environment,updated_at)
		SELECT client_id,space_id,?,?,?,? FROM clients WHERE client_id=? AND space_id=? AND revoked_at IS NULL
		ON CONFLICT(client_id) DO UPDATE SET device_token=excluded.device_token,topic=excluded.topic,
		environment=excluded.environment,updated_at=excluded.updated_at RETURNING client_id`,
		p.DeviceToken, p.Topic, p.Environment, time.Now().UTC().Format(time.RFC3339Nano), id, s.space).Scan(&id)
	if err == sql.ErrNoRows {
		err = errAuth
	}
	if err != nil {
		u.reject(w, r, err)
		return
	}
	respond(w, 200, map[string]any{"ok": true, "client_id": id, "environment": p.Environment})
}

type wakeRequest struct {
	Event   string   `json:"event"`
	Targets []string `json:"target_client_ids"`
}

// This is both the event allowlist and the complete set of alert texts.
var wakeAlerts = map[string]string{
	"approval_needed": "An agent needs your approval.",
	"agent_completed": "An agent has finished.",
	"agent_error":     "An agent encountered an error.",
}

type pushTarget struct {
	pushRegistration
	client, updated string
}

// A host can spend up to six slots immediately. Each queued slot drains in
// five seconds. Revocation drops the bucket under the same mutex.
func (u *uplink) allowPush(host string, now time.Time) bool {
	const interval = 5 * time.Second
	u.mu.Lock()
	defer u.mu.Unlock()
	next := u.pushNext[host]
	if next.After(now.Add(5 * interval)) {
		return false
	}
	if next.Before(now) {
		next = now
	}
	u.pushNext[host] = next.Add(interval)
	return true
}

func (u *uplink) pushTargets(ctx context.Context, token string, req wakeRequest) (string, []pushTarget, error) {
	u.gate.RLock()
	defer u.gate.RUnlock()
	s := u.store
	// Legacy registrations could share a secret. Even a revoked host that
	// still knows a shared secret must not be able to push as another host.
	var host string
	err := s.db.QueryRowContext(ctx, `SELECT min(host_id) FROM hosts WHERE space_id=?
		AND secret_hash=? HAVING count(*)=1 AND count(*) FILTER (WHERE status='active' AND revoked_at IS NULL)=1`,
		s.space, hashToken(token)).Scan(&host)
	if err == sql.ErrNoRows {
		return "", nil, errAuth
	}
	if err != nil {
		return "", nil, err
	}
	if !u.allowPush(host, time.Now()) {
		return "", nil, errCapacity
	}
	if u.apns == nil || req.Targets != nil && len(req.Targets) == 0 {
		return host, nil, nil
	}
	rows, err := s.db.QueryContext(ctx, `SELECT p.client_id,p.device_token,p.topic,p.environment,p.updated_at
		FROM client_push_tokens p JOIN clients c ON c.client_id=p.client_id AND c.space_id=p.space_id
		WHERE p.space_id=? AND c.revoked_at IS NULL`, s.space)
	if err != nil {
		return "", nil, err
	}
	defer rows.Close()
	var targets []pushTarget
	for rows.Next() {
		var p pushTarget
		if err := rows.Scan(&p.client, &p.DeviceToken, &p.Topic, &p.Environment, &p.updated); err != nil {
			return "", nil, err
		}
		// Reapply the current allowlist to registrations from previous runs.
		if p.valid(u.topics) && (req.Targets == nil || slices.Contains(req.Targets, p.client)) {
			targets = append(targets, p)
		}
	}
	return host, targets, rows.Err()
}

func (u *uplink) pushWake(w http.ResponseWriter, r *http.Request, token string) {
	// The host allows 6s including a cold 1s capability probe. Reserve 1s
	// for the POST handshake and response; include auth and slot waits.
	ctx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
	defer cancel()
	r = r.WithContext(ctx)
	raw := readRequest(w, r, 4096)
	if raw == nil {
		return
	}
	var req wakeRequest
	if !decodePush(raw, &req, "event", "target_client_ids") || wakeAlerts[req.Event] == "" {
		fail(w, 400, "invalid_push_wake")
		return
	}
	for _, id := range req.Targets {
		if !identifier.MatchString(id) {
			fail(w, 400, "invalid_push_wake")
			return
		}
	}
	host, targets, err := u.pushTargets(r.Context(), token, req)
	if err != nil {
		u.reject(w, r, err)
		return
	}
	if u.apns == nil {
		respond(w, 200, map[string]any{"ok": true, "apns_configured": false, "attempted": 0, "delivered": 0})
		return
	}
	attempted, delivered, pruned := u.deliverWake(r.Context(), host, req.Event, targets)
	respond(w, 200, map[string]any{"ok": true, "apns_configured": true, "attempted": attempted, "delivered": delivered, "pruned": pruned})
}

func (u *uplink) deliverWake(ctx context.Context, host, event string, targets []pushTarget) (attempted, delivered, pruned int) {
	// Construct a fresh payload exclusively from relay IDs and fixed categories.
	payload, _ := json.Marshal(map[string]any{
		"aps": map[string]any{
			"alert": map[string]string{"title": "ELO", "body": wakeAlerts[event]},
			"sound": "default",
		},
		"elo_uplink": map[string]string{"space_id": u.store.space, "host_id": host, "event": event},
	})
	collapse := "elo-uplink-" + host + "-" + event
	var wg sync.WaitGroup
	var mu sync.Mutex
dispatch:
	for i, p := range targets {
		select {
		case u.apns.slots <- struct{}{}:
			if ctx.Err() != nil {
				<-u.apns.slots
				break dispatch
			}
		case <-ctx.Done():
			break dispatch
		}
		attempted++
		// Split the remaining batch deadline across waves of up to one
		// request per slot. Slow targets in the first wave must leave
		// time for later devices, including those on the other endpoint.
		waves := 1 + (len(targets)-1)/cap(u.apns.slots) - i/cap(u.apns.slots)
		wg.Go(func() {
			defer func() { <-u.apns.slots }()
			requestCtx := ctx
			if deadline, ok := ctx.Deadline(); ok && waves > 1 {
				var cancel context.CancelFunc
				requestCtx, cancel = context.WithTimeout(ctx, time.Until(deadline)/time.Duration(waves))
				defer cancel()
			}
			sent, invalid := u.apns.send(requestCtx, p, collapse, payload)
			if invalid {
				// A response to an older registration must not delete its replacement.
				res, err := u.store.db.ExecContext(ctx, `DELETE FROM client_push_tokens
					WHERE client_id=? AND device_token=? AND updated_at=?`, p.client, p.DeviceToken, p.updated)
				if err != nil {
					log.Print("APNs token pruning failed")
					return
				}
				n, _ := res.RowsAffected()
				mu.Lock()
				pruned += int(n)
				mu.Unlock()
			}
			if sent {
				mu.Lock()
				delivered++
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	return
}

func (a *apnsSender) send(ctx context.Context, p pushTarget, collapse string, payload []byte) (sent, invalid bool) {
	jwt, err := a.providerToken(time.Now())
	if err != nil {
		return false, false
	}
	endpoint := a.cfg.ProductionEndpoint
	if p.Environment == "sandbox" {
		endpoint = a.cfg.SandboxEndpoint
	}
	url := strings.TrimRight(endpoint, "/") + "/3/device/" + p.DeviceToken
	req, err := http.NewRequestWithContext(ctx, "POST", url, bytes.NewReader(payload))
	if err != nil {
		return false, false
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "bearer "+jwt)
	req.Header.Set("apns-topic", p.Topic)
	req.Header.Set("apns-push-type", "alert")
	req.Header.Set("apns-priority", "10")
	req.Header.Set("apns-collapse-id", collapse)
	res, err := a.client.Do(req)
	if err != nil {
		// Transport errors may contain the device token in the URL.
		return false, false
	}
	defer res.Body.Close()
	defer io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
	switch res.StatusCode {
	case http.StatusOK:
		return true, false
	case http.StatusGone:
		return false, true
	case http.StatusBadRequest:
		var failure struct {
			Reason string `json:"reason"`
		}
		if json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&failure) == nil {
			return false, failure.Reason == "BadDeviceToken" || failure.Reason == "Unregistered"
		}
	}
	return false, false
}
