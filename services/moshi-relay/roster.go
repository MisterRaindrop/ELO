package main

import (
	"bytes"
	"crypto/ed25519"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"
)

const rosterLimit = 256 << 10

var (
	errOwnerRequired    = errors.New("owner_required")
	errInvalidBody      = errors.New("invalid_request")
	errInvalidSignature = errors.New("invalid_signature")
	errNonceReplay      = errors.New("nonce_replayed")
	errRosterVersion    = errors.New("roster_version_conflict")
)

type ownerInfo struct {
	Anchored bool   `json:"anchored"`
	Public   string `json:"owner_pub,omitempty"`
	Epoch    uint64 `json:"root_epoch,omitempty"`
	Client   string `json:"owner_client_id,omitempty"`
	Previous string `json:"previous_owner_client_id,omitempty"`
	Version  uint64 `json:"roster_version"`
}

const ownerFields = `owner_pub IS NOT NULL, coalesce(owner_pub,''), root_epoch, coalesce(owner_client_id,''), roster_version`

// The credential and the requested data must be valid in the same snapshot.
// Host secrets confer access to just these two GETs.
func (u *uplink) readSpace(w http.ResponseWriter, r *http.Request, token string) {
	const access = ` FROM spaces s WHERE s.space_id=? AND (
		EXISTS (SELECT 1 FROM clients WHERE space_id=s.space_id AND token_hash=? AND revoked_at IS NULL)
		OR EXISTS (SELECT 1 FROM hosts WHERE space_id=s.space_id AND secret_hash=? AND revoked_at IS NULL))`
	s, hash := u.store, hashToken(token)
	var result any
	var err error
	if r.URL.Path == "/api/v2/space/owner" {
		var o ownerInfo
		err = s.db.QueryRowContext(r.Context(), "SELECT "+ownerFields+access, s.space, hash, hash).
			Scan(&o.Anchored, &o.Public, &o.Epoch, &o.Client, &o.Version)
		result = o
	} else {
		var raw []byte
		err = s.db.QueryRowContext(r.Context(), "SELECT signed_roster_json"+access, s.space, hash, hash).Scan(&raw)
		result = map[string]any{"found": false}
		if raw != nil {
			result = map[string]any{"found": true, "signed_roster": json.RawMessage(raw)}
		}
	}
	if err == sql.ErrNoRows {
		err = errAuth
	}
	if err != nil {
		u.reject(w, r, err)
		return
	}
	respond(w, 200, result)
}

// Finish all network reads before acquiring the membership gate or SQLite
// write lock. The original signed JSON is also the representation we store.
func readRequest(w http.ResponseWriter, r *http.Request, limit int64) []byte {
	defer boundBody(w, r)()
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if _, tooLarge := errors.AsType[*http.MaxBytesError](err); tooLarge {
		fail(w, 413, "request_too_large")
		return nil
	}
	if err != nil || len(raw) == 0 || !utf8.Valid(raw) {
		fail(w, 400, "invalid_request")
		return nil
	}
	return raw
}

func decodeRequest(raw []byte, target any) bool {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	return d.Decode(target) == nil && d.Decode(new(any)) == io.EOF
}

func (u *uplink) ownerAPI(w http.ResponseWriter, r *http.Request, token string) {
	s, ctx, path := u.store, r.Context(), r.URL.Path
	client, err := s.client(ctx, token)
	if err != nil {
		u.reject(w, r, err)
		return
	}
	limit := int64(8192)
	if path == "/api/v2/space/roster" {
		limit = rosterLimit
	}
	raw := readRequest(w, r, limit)
	if raw == nil {
		return
	}

	var o ownerInfo
	var result any
	// Serialize commits and notifications with each other, revocation and
	// WS activation. Recheck membership after the potentially slow body read.
	u.gate.Lock()
	err = s.update(ctx, func(tx *sql.Tx) error {
		var pub string
		var paused bool
		err := tx.QueryRowContext(ctx, "SELECT "+ownerFields+`,c.noise_pub_key,enrollment_paused
			FROM spaces s JOIN clients c ON c.space_id=s.space_id
			WHERE s.space_id=? AND c.client_id=? AND c.revoked_at IS NULL`, s.space, client).
			Scan(&o.Anchored, &o.Public, &o.Epoch, &o.Client, &o.Version, &pub, &paused)
		if err == sql.ErrNoRows {
			return errAuth
		}
		if err != nil {
			return err
		}
		switch path {
		case "/api/v2/space/owner-anchor":
			result = &o
			return o.anchor(tx, s.space, client, raw)
		case "/api/v2/space/recover-owner":
			result = &o
			return o.recover(tx, s.space, client, pub, raw)
		}
		if !o.Anchored || client != o.Client {
			return errOwnerRequired
		}
		if path == "/api/v2/client-enroll-tokens" {
			if paused {
				return errPaused
			}
			result, err = issueEnrollToken(tx, s.space, client, raw)
			return err
		}
		if err = o.putRoster(tx, s.space, raw); err != nil {
			return err
		}
		result = map[string]any{"ok": true, "version": o.Version, "root_epoch": o.Epoch}
		return nil
	})
	if err == nil && path == "/api/v2/space/roster" {
		u.publishRoster(o.Version, o.Epoch)
	}
	u.gate.Unlock()

	switch err {
	case nil:
		respond(w, 200, result)
	case errRosterVersion:
		respond(w, 409, map[string]any{"error": err.Error(), "current_version": o.Version})
	case errNonceReplay:
		fail(w, 409, err.Error())
	case errOwnerRequired:
		fail(w, 403, err.Error())
	case errInvalidSignature, errInvalidBody:
		fail(w, 400, err.Error())
	default:
		u.reject(w, r, err)
	}
}

func (o *ownerInfo) anchor(tx *sql.Tx, space, client string, raw []byte) error {
	var req struct {
		Public string `json:"owner_pub"`
		Epoch  uint64 `json:"root_epoch"`
	}
	if !decodeRequest(raw, &req) || req.Epoch != 1 {
		return errInvalidBody
	}
	if _, ok := decodeCanonicalBase64(req.Public, ed25519.PublicKeySize); !ok {
		return errInvalidBody
	}
	if o.Anchored {
		if o.Public != req.Public || o.Epoch != req.Epoch || o.Client != client {
			return errConflict
		}
		return nil
	}
	o.Anchored, o.Public, o.Epoch, o.Client = true, req.Public, req.Epoch, client
	_, err := tx.Exec("UPDATE spaces SET owner_pub=?,root_epoch=?,owner_client_id=?,roster_version=0 WHERE space_id=?", o.Public, o.Epoch, client, space)
	return err
}

func (o *ownerInfo) recover(tx *sql.Tx, space, client, pub string, raw []byte) error {
	var req struct {
		Epoch     uint64 `json:"root_epoch"`
		Nonce     string `json:"nonce"`
		Signature string `json:"signature"`
	}
	if !decodeRequest(raw, &req) || !o.Anchored || req.Epoch != o.Epoch || strings.TrimSpace(req.Nonce) == "" {
		return errInvalidBody
	}
	if !verifyOwner(o.Public, req.Signature, recoverOwnerInput(space, o.Epoch, client, pub, req.Nonce)) {
		return errInvalidSignature
	}
	// A single Space per DB. Remember the last 1024 successful challenges
	// across restarts, in the same transaction as the change of owner.
	res, err := tx.Exec("INSERT INTO owner_recovery_nonces VALUES (?) ON CONFLICT DO NOTHING", hashToken(req.Nonce))
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil {
		return err
	} else if n == 0 {
		return errNonceReplay
	}
	if _, err = tx.Exec(`DELETE FROM owner_recovery_nonces WHERE rowid IN
		(SELECT rowid FROM owner_recovery_nonces ORDER BY rowid DESC LIMIT -1 OFFSET 1024)`); err != nil {
		return err
	}
	if o.Client != client {
		if _, err = tx.Exec("DELETE FROM client_enroll_tokens WHERE issuer_client_id=? AND consumed_at IS NULL", o.Client); err != nil {
			return err
		}
	}
	o.Previous, o.Client = o.Client, client
	_, err = tx.Exec("UPDATE spaces SET owner_client_id=? WHERE space_id=?", client, space)
	return err
}

func (o *ownerInfo) putRoster(tx *sql.Tx, space string, raw []byte) error {
	var signed struct {
		Roster    json.RawMessage `json:"roster"`
		Public    string          `json:"owner_pub"`
		Signature string          `json:"signature"`
	}
	// Only the envelope is strict. Decode known v1 fields permissively at
	// every level and persist the complete signed document, including extensions.
	var roster deviceRoster
	if !decodeRequest(raw, &signed) || signed.Public != o.Public ||
		json.Unmarshal(signed.Roster, &roster) != nil || roster.V != 1 || roster.Space != space ||
		roster.Epoch != o.Epoch || roster.IssuedAt == "" {
		return errInvalidBody
	}
	if !verifyOwner(signed.Public, signed.Signature, roster.signingInput()) {
		return errInvalidSignature
	}
	// BEGIN IMMEDIATE holds the write lock from the owner/version read.
	if roster.Version != o.Version+1 {
		return errRosterVersion
	}
	return tx.QueryRow(`UPDATE spaces SET signed_roster_json=?,roster_version=?
		WHERE space_id=? AND owner_client_id=? AND roster_version=? RETURNING roster_version`,
		string(raw), roster.Version, space, o.Client, o.Version).Scan(&o.Version)
}
