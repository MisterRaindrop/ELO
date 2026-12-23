package main

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

func deviceTypeOK(value string) bool {
	return value == "macos" || value == "ios"
}

func issueEnrollToken(tx *sql.Tx, space, issuer string, raw []byte) (any, error) {
	var req struct {
		Type    string   `json:"device_type"`
		Name    string   `json:"device_name"`
		Targets []string `json:"allowed_targets"`
		Scope   string   `json:"mobile_scope"`
		TTL     int      `json:"ttl_seconds"`
	}
	if !decodeRequest(raw, &req) || !deviceTypeOK(req.Type) || len(req.Name) > 128 || req.TTL < 0 {
		return nil, errInvalidBody
	}
	if req.TTL == 0 || req.TTL > 600 {
		req.TTL = 600
	}
	targets, err := json.Marshal(req.Targets)
	if err != nil {
		return nil, err
	}
	token := randomHex(32)
	hash := hashToken(token)
	now := time.Now().UTC()
	expires := now.Add(time.Duration(req.TTL) * time.Second).Format(time.RFC3339Nano)
	_, err = tx.Exec(`INSERT INTO client_enroll_tokens
		(token_hash,space_id,issuer_client_id,device_type,device_name,allowed_targets_json,mobile_scope,created_at,expires_at)
		VALUES(?,?,?,?,?,?,?,?,?)`, hash, space, issuer, req.Type, req.Name, string(targets), req.Scope, now.Format(time.RFC3339Nano), expires)
	return map[string]string{"enroll_token": token, "token_hash": hash, "space_id": space, "expires_at": expires}, err
}

type pairRequest struct {
	Space  string `json:"space_id"`
	Public string `json:"noise_pub_key"`
	Type   string `json:"device_type"`
	Name   string `json:"device_name"`
	SSH    string `json:"ssh_pub"`
	MAC    string `json:"proof_mac"`
}

func (u *uplink) enrollWithToken(w http.ResponseWriter, r *http.Request, token string) {
	raw := readRequest(w, r, 8192)
	if raw == nil {
		return
	}
	var req pairRequest
	if !decodeRequest(raw, &req) || !deviceTypeOK(req.Type) || strings.TrimSpace(req.Name) == "" || len(req.Name) > 128 || len(req.MAC) != 64 {
		fail(w, 400, "invalid_registration")
		return
	}
	key, ok := decodeBase64(req.Public, 32)
	if _, err := hex.DecodeString(req.MAC); !ok || err != nil {
		fail(w, 400, "invalid_registration")
		return
	}
	s, ctx := u.store, r.Context()
	if req.Space != s.space {
		u.reject(w, r, errAuth)
		return
	}
	hash := hashToken(token)
	// Both peers MAC the empty client_id slot before the relay assigns an ID.
	id, secret := randomHex(16), randomHex(32)
	var owner string
	var epoch uint64
	err := s.update(ctx, func(tx *sql.Tx) error {
		var issuer, expires string
		var paused bool
		err := tx.QueryRowContext(ctx, `SELECT t.issuer_client_id,t.expires_at,s.owner_pub,s.root_epoch,s.enrollment_paused
			FROM client_enroll_tokens t JOIN spaces s ON s.space_id=t.space_id AND s.owner_client_id=t.issuer_client_id
			JOIN clients c ON c.client_id=t.issuer_client_id AND c.space_id=t.space_id AND c.revoked_at IS NULL
			WHERE t.token_hash=? AND t.space_id=? AND t.device_type=? AND t.consumed_at IS NULL`,
			hash, req.Space, req.Type).Scan(&issuer, &expires, &owner, &epoch, &paused)
		if err == sql.ErrNoRows {
			return errAuth
		}
		if err != nil {
			return err
		}
		now := time.Now().UTC()
		if expiry, err := time.Parse(time.RFC3339Nano, expires); err != nil || !now.Before(expiry) {
			return errAuth
		}
		if paused {
			return errPaused
		}
		stamp := now.Format(time.RFC3339Nano)
		if _, err = tx.ExecContext(ctx, "UPDATE client_enroll_tokens SET consumed_at=? WHERE token_hash=?", stamp, hash); err != nil {
			return err
		}
		if err = s.insertClient(ctx, tx, id, req.Name, base64.StdEncoding.EncodeToString(key), secret, now.UnixMilli()); err != nil {
			return err
		}
		// Only the issuer knows the pairing secret. Preserve the submitted
		// public key spelling for its HMAC, even when clients uses padded base64.
		_, err = tx.ExecContext(ctx, `INSERT INTO pairing_proofs
			(token_hash,space_id,issuer_client_id,client_id,device_type,device_name,client_pub,ssh_pub,proof_mac,enrolled_at)
			VALUES(?,?,?,?,?,?,?,?,?,?)`, hash, req.Space, issuer, id, req.Type, req.Name, req.Public, trimJS(req.SSH), req.MAC, stamp)
		return err
	})
	if err != nil {
		u.reject(w, r, err)
		return
	}
	respond(w, 200, map[string]any{"space_id": s.space, "client_id": id, "client_token": secret, "owner_pub": owner, "root_epoch": epoch})
}

func (s *store) pairingProof(ctx context.Context, client, hash string) (any, error) {
	var id, typ, name, pub, ssh, mac, enrolled string
	err := s.db.QueryRowContext(ctx, `SELECT client_id,device_type,device_name,client_pub,coalesce(ssh_pub,''),proof_mac,enrolled_at
		FROM pairing_proofs WHERE token_hash=? AND space_id=? AND issuer_client_id=?`,
		strings.ToLower(hash), s.space, client).Scan(&id, &typ, &name, &pub, &ssh, &mac, &enrolled)
	if err == sql.ErrNoRows {
		return map[string]bool{"found": false}, nil
	}
	return map[string]any{"found": true, "client_id": id, "device_type": typ, "device_name": name, "client_pub": pub,
		"ssh_pub": ssh, "proof_mac": mac, "enrolled_at": enrolled}, err
}
