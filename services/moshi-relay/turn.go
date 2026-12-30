package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// One slot per configured server, protected by hub.mu. Never store issued
// credentials. Releasing a slot does not revoke coturn allocations.
type turnState struct {
	rate      rateWindow
	sessionID string
	phone     [32]byte
	expires   int64
}

type turnRequest struct {
	ServerID    string `json:"serverId"`
	SessionID   string `json:"sessionId"`
	DeviceAlias string `json:"deviceAlias"`
}

type turnICEServer struct {
	URLs       []string `json:"urls"`
	Username   string   `json:"username"`
	Credential string   `json:"credential"`
}

type turnResponse struct {
	Realm     string        `json:"realm"`
	ExpiresAt int64         `json:"expiresAt"`
	TTLSec    int           `json:"ttlSec"`
	Mac       turnICEServer `json:"mac"`
	IPhone    turnICEServer `json:"iphone"`
}

func (t turnSettings) credential(serverID, deviceAlias string, expires int64) turnICEServer {
	// coturn strips the REST timestamp for user-quota. Keep the suffix
	// stable across renewals and sessions, and separate it from the password MAC.
	id := hmac.New(sha256.New, t.secret)
	id.Write([]byte("moshi-turn-device-v1\x00" + serverID + "\x00" + deviceAlias))
	username := strconv.FormatInt(expires, 10) + ":" + hex.EncodeToString(id.Sum(nil))

	// draft-uberti-behave-turn-rest-00 section 2.2, coturn use-auth-secret.
	mac := hmac.New(sha1.New, t.secret)
	mac.Write([]byte(username))
	return turnICEServer{URLs: t.URLs, Username: username, Credential: base64.StdEncoding.EncodeToString(mac.Sum(nil))}
}

func (h *hub) serveTURN(w http.ResponseWriter, r *http.Request) {
	const sessions = "/v1/turn/sessions/"
	var req turnRequest
	switch {
	case r.URL.Path == "/v1/turn/credentials":
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			fail(w, 405, "method_not_allowed")
			return
		}
	case strings.HasPrefix(r.URL.Path, sessions):
		if r.Method != http.MethodDelete {
			w.Header().Set("Allow", http.MethodDelete)
			fail(w, 405, "method_not_allowed")
			return
		}
		req.SessionID = strings.TrimPrefix(r.URL.Path, sessions)
	default:
		http.NotFound(w, r)
		return
	}

	// Missing or ambiguous authorization should not require reading a body.
	if bearer(r) != "" && r.Method == http.MethodPost {
		_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(5 * time.Second))
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
		d.DisallowUnknownFields()
		if d.Decode(&req) != nil || d.Decode(new(any)) != io.EOF {
			fail(w, 400, "invalid_request")
			return
		}
	}
	if ids := r.URL.Query()["serverId"]; len(ids) != 0 {
		if len(ids) != 1 || req.ServerID != "" && req.ServerID != ids[0] {
			fail(w, 400, "invalid_server_id")
			return
		}
		req.ServerID = ids[0]
	}

	cfg, expires, status := h.reserveTURN(r, req)
	if status == http.StatusNoContent {
		respond(w, status, nil)
		return
	}
	if status != http.StatusOK {
		if status == http.StatusUnauthorized {
			w.Header().Set("WWW-Authenticate", "Bearer")
		}
		fail(w, status, http.StatusText(status))
		return
	}
	respond(w, 200, turnResponse{
		Realm: cfg.Realm, ExpiresAt: expires, TTLSec: cfg.TTLSec,
		Mac:    cfg.credential(req.ServerID, "mac", expires),
		IPhone: cfg.credential(req.ServerID, "iphone:"+req.DeviceAlias, expires),
	})
}

// Authenticate, check the server budget and take a single immutable config
// snapshot in the same critical section as SIGHUP. No network I/O under mu.
func (h *hub) reserveTURN(r *http.Request, req turnRequest) (turnSettings, int64, int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	cfg := h.cfg
	if h.stopping {
		return turnSettings{}, 0, http.StatusServiceUnavailable
	}
	if !cfg.TURN.Enabled {
		return turnSettings{}, 0, http.StatusNotFound
	}
	now := time.Now()
	expected, known := cfg.secrets[req.ServerID]
	missing := bearer(r) == ""
	if missing || !authorized(r.Header.Get("Authorization"), expected) || !known {
		if !h.limiter.allow(cfg.clientIP(r), now, cfg.Limits.IPPerMinute) {
			return turnSettings{}, 0, http.StatusTooManyRequests
		}
		if missing {
			return turnSettings{}, 0, http.StatusUnauthorized
		}
		return turnSettings{}, 0, http.StatusForbidden
	}
	if !identifier.MatchString(req.SessionID) || req.DeviceAlias != "" && !identifier.MatchString(req.DeviceAlias) {
		return turnSettings{}, 0, http.StatusBadRequest
	}
	state := &h.macs[req.ServerID].turn
	if r.Method == http.MethodDelete {
		// A delayed DELETE must never release a different session. Keep
		// release available even after the issuance budget has run out.
		if state.sessionID == req.SessionID {
			*state = turnState{rate: state.rate}
		}
		return turnSettings{}, 0, http.StatusNoContent
	}
	if now.Sub(state.rate.start) >= time.Minute {
		state.rate = rateWindow{start: now}
	}
	if state.rate.count >= cfg.TURN.RateLimitPerMin {
		return turnSettings{}, 0, http.StatusTooManyRequests
	}
	state.rate.count++
	phone := sha256.Sum256([]byte(req.DeviceAlias))
	if state.expires > now.Unix() && (state.sessionID != req.SessionID || state.phone != phone) {
		return turnSettings{}, 0, http.StatusConflict
	}
	state.sessionID, state.phone = req.SessionID, phone
	expires := now.Unix() + int64(cfg.TURN.TTLSec)
	// A shorter TTL after SIGHUP cannot shorten previously issued credentials.
	state.expires = max(state.expires, expires)
	return cfg.TURN, expires, http.StatusOK
}
