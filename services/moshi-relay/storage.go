package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

// One Space per instance. Legacy timestamps are UTC Unix milliseconds.
// The marker holds the Space ID, so swapping two valid databases fails closed.
// Include revoked hosts: push authentication rejects ambiguous historical
// secrets. This is a non-unique, additive index on all v4 installations.
const pushAuthIndex = `CREATE INDEX IF NOT EXISTS hosts_by_space_secret ON hosts(space_id,secret_hash);`

const schema = `
CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
INSERT INTO schema_migrations VALUES (4);
CREATE TABLE spaces (
  space_id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL,
  space_key_hash TEXT NOT NULL, previous_key_hash TEXT, previous_key_grace_until INTEGER,
  enrollment_paused INTEGER NOT NULL DEFAULT 0 CHECK(enrollment_paused IN (0,1))
);
CREATE TABLE clients (
  client_id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces,
  name TEXT NOT NULL, noise_pub_key TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL, revoked_at INTEGER
);
CREATE UNIQUE INDEX live_clients ON clients(space_id,noise_pub_key) WHERE revoked_at IS NULL;
CREATE TABLE hosts (
  host_id TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces,
  name TEXT NOT NULL, noise_pub_key TEXT NOT NULL, secret_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('staging','active','revoked')),
  created_at INTEGER NOT NULL, activated_at INTEGER, revoked_at INTEGER,
  meta_json TEXT, attest_token_hash TEXT, host_key_revision INTEGER
);
CREATE UNIQUE INDEX live_hosts ON hosts(space_id,noise_pub_key) WHERE revoked_at IS NULL;
CREATE INDEX hosts_by_token ON hosts(attest_token_hash) WHERE attest_token_hash IS NOT NULL;
CREATE TABLE join_tokens (
  token_hash TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces,
  client_id TEXT NOT NULL REFERENCES clients, expires_at INTEGER NOT NULL,
  consumed_by_host_id TEXT REFERENCES hosts ON DELETE CASCADE,
  consumed_noise_pub TEXT, consumed_secret_hash TEXT
);
CREATE INDEX token_expiry ON join_tokens(expires_at);
` + ownerSchema + pushSchema + pushAuthIndex

// Shared by fresh installs and live upgrades.
const ownerSchema = `
ALTER TABLE spaces ADD COLUMN owner_pub TEXT;
ALTER TABLE spaces ADD COLUMN root_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spaces ADD COLUMN owner_client_id TEXT;
ALTER TABLE spaces ADD COLUMN roster_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE spaces ADD COLUMN signed_roster_json TEXT;
CREATE TABLE client_enroll_tokens (
  token_hash TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces,
  issuer_client_id TEXT NOT NULL REFERENCES clients, device_type TEXT NOT NULL,
  device_name TEXT, allowed_targets_json TEXT, mobile_scope TEXT,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, consumed_at TEXT
);
CREATE TABLE pairing_proofs (
  token_hash TEXT PRIMARY KEY, space_id TEXT NOT NULL REFERENCES spaces,
  issuer_client_id TEXT NOT NULL REFERENCES clients, client_id TEXT NOT NULL REFERENCES clients,
  device_type TEXT NOT NULL, device_name TEXT NOT NULL, client_pub TEXT NOT NULL,
  ssh_pub TEXT, proof_mac TEXT NOT NULL, enrolled_at TEXT NOT NULL
);
CREATE TABLE owner_recovery_nonces (nonce_hash TEXT PRIMARY KEY);
`

const pushSchema = `
CREATE TABLE client_push_tokens (
  client_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, device_token TEXT NOT NULL,
  topic TEXT NOT NULL, environment TEXT NOT NULL, updated_at TEXT NOT NULL,
  FOREIGN KEY(client_id) REFERENCES clients(client_id) ON DELETE CASCADE
);
CREATE INDEX client_push_tokens_space ON client_push_tokens(space_id);
`

var (
	errAuth        = errors.New("invalid or revoked credential")
	errPaused      = errors.New("enrollment paused")
	errCapacity    = errors.New("capacity exceeded")
	errConflict    = errors.New("identity or token conflict")
	errMissing     = errors.New("identity not found")
	errUnavailable = errors.New("relay_storage_unavailable")
)

type store struct {
	db      *sql.DB
	version int
	space   string
	cfg     uplinkSettings
	file    os.FileInfo
}

func randomHex(size int) string {
	data := make([]byte, size)
	rand.Read(data)
	return hex.EncodeToString(data)
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func openDatabase(path string) (*sql.DB, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	uri := url.URL{Scheme: "file", Path: abs}
	// Even init-space creates the private file explicitly. No connection
	// in this pool may recreate a vanished database.
	db, err := sql.Open("sqlite", uri.String()+"?mode=rw&_pragma=foreign_keys(1)&_pragma=journal_mode(WAL)&_pragma=busy_timeout(5000)&_txlock=immediate")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(8)
	return db, nil
}

func writePrivate(path string, data []byte) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	return errors.Join(err, f.Sync(), f.Close(), syncDir(filepath.Dir(path)))
}

func initSpace(cfg uplinkSettings, name string) (id, key string, err error) {
	if strings.TrimSpace(name) == "" {
		return "", "", errors.New("init-space requires --name")
	}
	if _, err := os.Lstat(cfg.InstanceMetaPath); !errors.Is(err, os.ErrNotExist) {
		return "", "", errors.New("instance marker exists or is inaccessible, restore the existing instance")
	}
	for _, path := range []string{cfg.SQLitePath, cfg.InstanceMetaPath} {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			return "", "", err
		}
	}
	if err := writePrivate(cfg.SQLitePath, nil); err != nil {
		return "", "", err
	}
	db, err := openDatabase(cfg.SQLitePath)
	if err != nil {
		return "", "", err
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		return "", "", err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(schema); err != nil {
		return "", "", err
	}
	id, key = randomHex(16), randomHex(32)
	if _, err = tx.Exec("INSERT INTO spaces(space_id,name,created_at,space_key_hash) VALUES(?,?,?,?)", id, name, time.Now().UnixMilli(), hashToken(key)); err != nil {
		return "", "", err
	}
	if err = tx.Commit(); err != nil {
		return "", "", err
	}
	if err = writePrivate(cfg.InstanceMetaPath, []byte(id+"\n")); err != nil {
		return "", "", err
	}
	return id, key, nil
}

func openStore(cfg uplinkSettings) (*store, error) {
	meta, err := os.ReadFile(cfg.InstanceMetaPath)
	if err != nil {
		return nil, err
	}
	info, err := os.Stat(cfg.SQLitePath)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		return nil, errUnavailable
	}
	db, err := openDatabase(cfg.SQLitePath)
	if err != nil {
		return nil, err
	}
	s := &store{db: db, cfg: cfg, file: info, space: strings.TrimSpace(string(meta))}
	if err = s.verify(); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *store) verify() error {
	var result string
	if err := s.db.QueryRow("PRAGMA integrity_check").Scan(&result); err != nil {
		return err
	}
	if result != "ok" {
		return errors.New("SQLite integrity check failed")
	}
	var bad int
	if err := s.db.QueryRow("SELECT count(*) FROM pragma_foreign_key_check").Scan(&bad); err != nil {
		return err
	}
	if bad != 0 {
		return errors.New("SQLite foreign key check failed")
	}
	if err := s.db.QueryRow("SELECT version FROM schema_migrations WHERE (SELECT count(*) FROM schema_migrations)=1").Scan(&s.version); err != nil {
		return err
	}
	switch s.version {
	case 1: // CLI and backup must still work before the first live startup.
	case 2, 3, 4:
		if _, err := s.db.Exec("SELECT meta_json,attest_token_hash,host_key_revision FROM hosts LIMIT 0"); err != nil {
			return err
		}
		if s.version >= 3 {
			if _, err := s.db.Exec(`SELECT owner_pub,root_epoch,owner_client_id,roster_version,signed_roster_json,
				t.token_hash,t.space_id,t.issuer_client_id,t.device_type,t.device_name,t.allowed_targets_json,
				t.mobile_scope,t.created_at,t.expires_at,t.consumed_at,p.token_hash,p.space_id,p.issuer_client_id,
				p.client_id,p.device_type,p.device_name,p.client_pub,p.ssh_pub,p.proof_mac,p.enrolled_at,nonce_hash
				FROM spaces,client_enroll_tokens t,pairing_proofs p,owner_recovery_nonces LIMIT 0`); err != nil {
				return err
			}
		}
		if s.version >= 4 {
			if _, err := s.db.Exec(`SELECT client_id,space_id,device_token,topic,environment,updated_at
				FROM client_push_tokens INDEXED BY client_push_tokens_space LIMIT 0`); err != nil {
				return err
			}
		}
	default:
		return fmt.Errorf("unsupported schema version %d", s.version)
	}
	return s.health(context.Background())
}

// Only newUplink may call this, while holding the live instance lock.
// Publish a complete, durable snapshot before touching any schema objects.
func (s *store) migrateToV4() error {
	dir := filepath.Dir(s.cfg.SQLitePath)
	backup := fmt.Sprintf("%s.v%d.bak", s.cfg.SQLitePath, s.version)
	// A retry after rolled-back DDL can refresh its snapshot, but must
	// never replace the locked marker or follow a backup symlink.
	if old, err := os.Lstat(backup); err == nil {
		marker, err := os.Stat(s.cfg.InstanceMetaPath)
		if err != nil || !old.Mode().IsRegular() || os.SameFile(old, marker) || os.SameFile(old, s.file) {
			return errors.New("unsafe migration backup destination")
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	f, err := os.CreateTemp(dir, ".relay-backup-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = s.db.Exec("VACUUM INTO ?", f.Name()); err != nil {
		f.Close()
		return err
	}
	if err = errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	if err = os.Rename(f.Name(), backup); err != nil {
		return err
	}
	if err = syncDir(dir); err != nil {
		return err
	}
	err = s.update(context.Background(), func(tx *sql.Tx) error {
		if s.version == 1 {
			if _, err := tx.Exec(`
				ALTER TABLE hosts ADD COLUMN meta_json TEXT;
				ALTER TABLE hosts ADD COLUMN attest_token_hash TEXT;
				ALTER TABLE hosts ADD COLUMN host_key_revision INTEGER;
				CREATE INDEX hosts_by_token ON hosts(attest_token_hash) WHERE attest_token_hash IS NOT NULL;`); err != nil {
				return err
			}
		}
		if s.version < 3 {
			if _, err := tx.Exec(ownerSchema); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(pushSchema); err != nil {
			return err
		}
		if _, err := tx.Exec("UPDATE schema_migrations SET version=4 WHERE version=?", s.version); err != nil {
			return err
		}
		var version int
		if err := tx.QueryRow("SELECT version FROM schema_migrations WHERE (SELECT count(*) FROM schema_migrations)=1").Scan(&version); err != nil {
			return err
		}
		if version != 4 {
			return errors.New("schema migration did not advance to v4")
		}
		return nil
	})
	if err != nil {
		return err
	}
	return s.verify()
}

func (s *store) health(ctx context.Context) error {
	if s == nil {
		return errUnavailable
	}
	info, err := os.Stat(s.cfg.SQLitePath)
	if err != nil || !os.SameFile(info, s.file) || info.Size() == 0 {
		return errUnavailable
	}
	var id string
	if err = s.db.QueryRowContext(ctx, "SELECT space_id FROM spaces WHERE (SELECT count(*) FROM spaces)=1").Scan(&id); err != nil || id != s.space {
		return errUnavailable
	}
	return nil
}

// The DSN makes BeginTx use BEGIN IMMEDIATE. Check credentials, expiry,
// capacity and consumption under that same write lock, including on retry.
func (s *store) update(ctx context.Context, fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type clientInfo struct {
	ID      string `json:"client_id"`
	Name    string `json:"name"`
	Public  string `json:"noise_pub_key"`
	Created int64  `json:"created_at"`
	Revoked *int64 `json:"revoked_at,omitempty"`
}

type hostInfo struct {
	ID           string   `json:"host_id"`
	Name         string   `json:"name"`
	Public       string   `json:"noise_pub_key"`
	Status       string   `json:"status"`
	Created      int64    `json:"created_at"`
	Activated    *int64   `json:"activated_at,omitempty"`
	Revoked      *int64   `json:"revoked_at,omitempty"`
	Online       bool     `json:"online"`
	Conflict     bool     `json:"identity_conflict,omitempty"`
	Capabilities []string `json:"capabilities,omitempty"`
}

type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func listClients(ctx context.Context, q queryer, since int64) ([]clientInfo, error) {
	rows, err := q.QueryContext(ctx, "SELECT client_id,name,noise_pub_key,created_at,revoked_at FROM clients WHERE created_at>=? ORDER BY created_at,client_id", since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []clientInfo{}
	for rows.Next() {
		var c clientInfo
		if err := rows.Scan(&c.ID, &c.Name, &c.Public, &c.Created, &c.Revoked); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

const hostFields = "host_id,name,noise_pub_key,status,created_at,activated_at,revoked_at"
const hostFieldsWithMeta = hostFields + ",meta_json"

func parseHostCapabilities(meta sql.NullString) []string {
	if !meta.Valid || meta.String == "" {
		return nil
	}
	var parsed struct {
		Capabilities []string `json:"capabilities"`
	}
	if json.Unmarshal([]byte(meta.String), &parsed) != nil || len(parsed.Capabilities) == 0 {
		return nil
	}
	return parsed.Capabilities
}

func (h *hostInfo) scan(row interface{ Scan(...any) error }) error {
	return row.Scan(&h.ID, &h.Name, &h.Public, &h.Status, &h.Created, &h.Activated, &h.Revoked)
}

func (h *hostInfo) scanWithMeta(row interface{ Scan(...any) error }) error {
	var meta sql.NullString
	if err := row.Scan(&h.ID, &h.Name, &h.Public, &h.Status, &h.Created, &h.Activated, &h.Revoked, &meta); err != nil {
		return err
	}
	h.Capabilities = parseHostCapabilities(meta)
	return nil
}

func listHosts(ctx context.Context, q queryer, since int64, liveOnly, withMeta bool) ([]hostInfo, error) {
	fields := hostFields
	if withMeta {
		fields = hostFieldsWithMeta
	}
	query := "SELECT " + fields + " FROM hosts WHERE created_at>=?"
	if liveOnly {
		query += " AND revoked_at IS NULL"
	}
	rows, err := q.QueryContext(ctx, query+" ORDER BY created_at,host_id", since)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []hostInfo{}
	for rows.Next() {
		var h hostInfo
		var scanErr error
		if withMeta {
			scanErr = h.scanWithMeta(rows)
		} else {
			scanErr = h.scan(rows)
		}
		if scanErr != nil {
			return nil, scanErr
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

func (s *store) enroll(ctx context.Context, key, name, pub string) (string, string, error) {
	id, token := randomHex(16), randomHex(32)
	err := s.update(ctx, func(tx *sql.Tx) error {
		var paused bool
		now := time.Now().UnixMilli()
		hash := hashToken(key)
		err := tx.QueryRowContext(ctx, `SELECT enrollment_paused FROM spaces WHERE space_id=? AND
            (space_key_hash=? OR (previous_key_hash=? AND previous_key_grace_until>?))`, s.space, hash, hash, now).Scan(&paused)
		if err == sql.ErrNoRows {
			return errAuth
		}
		if err != nil {
			return err
		}
		if paused {
			return errPaused
		}
		return s.insertClient(ctx, tx, id, name, pub, token, now)
	})
	return id, token, err
}

func (s *store) insertClient(ctx context.Context, tx *sql.Tx, id, name, pub, token string, now int64) error {
	var count, dup int
	if err := tx.QueryRowContext(ctx, "SELECT count(*),count(*) FILTER (WHERE noise_pub_key=?) FROM clients WHERE revoked_at IS NULL", pub).Scan(&count, &dup); err != nil {
		return err
	}
	if dup != 0 {
		return errConflict
	}
	if count >= s.cfg.MaxClients {
		return errCapacity
	}
	_, err := tx.ExecContext(ctx, "INSERT INTO clients(client_id,space_id,name,noise_pub_key,token_hash,created_at) VALUES(?,?,?,?,?,?)", id, s.space, name, pub, hashToken(token), now)
	return err
}

func (s *store) client(ctx context.Context, token string) (string, error) {
	var id string
	err := s.db.QueryRowContext(ctx, "SELECT client_id FROM clients WHERE space_id=? AND token_hash=? AND revoked_at IS NULL", s.space, hashToken(token)).Scan(&id)
	if err == sql.ErrNoRows {
		return "", errAuth
	}
	return id, err
}

func (s *store) host(ctx context.Context, id, secret string) error {
	var found int
	err := s.db.QueryRowContext(ctx, "SELECT 1 FROM hosts WHERE host_id=? AND secret_hash=? AND revoked_at IS NULL", id, hashToken(secret)).Scan(&found)
	if err == sql.ErrNoRows {
		return errAuth
	}
	return err
}

func (s *store) issueJoin(ctx context.Context, clientID string) (string, int64, error) {
	token := randomHex(32)
	expiry := time.Now().Add(10 * time.Minute).UnixMilli()
	result, err := s.db.ExecContext(ctx, `INSERT INTO join_tokens(token_hash,space_id,client_id,expires_at)
        SELECT ?,space_id,client_id,? FROM clients WHERE client_id=? AND revoked_at IS NULL`, hashToken(token), expiry, clientID)
	if err != nil {
		return "", 0, err
	}
	if n, err := result.RowsAffected(); err != nil || n == 0 {
		return "", 0, errAuth
	}
	return token, expiry, nil
}

func (s *store) register(ctx context.Context, token, name, pub, secretHash string) (string, error) {
	return s.registerWithMeta(ctx, token, name, pub, secretHash, nil)
}

func (s *store) registerWithMeta(ctx context.Context, token, name, pub, secretHash string, meta []byte) (string, error) {
	var id string
	err := s.update(ctx, func(tx *sql.Tx) error {
		now, hash := time.Now().UnixMilli(), hashToken(token)
		var consumed, key, secret sql.NullString
		err := tx.QueryRowContext(ctx, `SELECT consumed_by_host_id,consumed_noise_pub,consumed_secret_hash
            FROM join_tokens WHERE token_hash=? AND space_id=? AND expires_at>?
            AND (? OR NOT EXISTS (SELECT 1 FROM hosts WHERE host_id=consumed_by_host_id AND revoked_at IS NOT NULL))`,
			hash, s.space, now, meta == nil).Scan(&consumed, &key, &secret)
		if err == sql.ErrNoRows {
			return errAuth
		}
		if err != nil {
			return err
		}
		if consumed.Valid {
			if key.String != pub || secret.String != secretHash {
				return errConflict
			}
			id = consumed.String
			return nil
		}
		// Resuming staging and re-attesting an active host both preserve its
		// identity, activation time, name and any existing control connection.
		var existing, status string
		err = tx.QueryRowContext(ctx, "SELECT host_id,secret_hash,status FROM hosts WHERE space_id=? AND noise_pub_key=? AND revoked_at IS NULL", s.space, pub).Scan(&id, &existing, &status)
		switch err {
		case nil:
			if existing != secretHash || (status != "staging" && status != "active") {
				return errConflict
			}
		case sql.ErrNoRows:
			// Phase 1 allowed independent registrations with a shared
			// secret. An attested identity must match both credentials.
			var conflict bool
			if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM hosts WHERE space_id=? AND
				((secret_hash=? AND revoked_at IS NULL AND (? OR meta_json IS NOT NULL))
				OR (noise_pub_key=? AND revoked_at IS NOT NULL AND ?)))`,
				s.space, secretHash, meta != nil, pub, meta != nil).Scan(&conflict); err != nil {
				return err
			}
			if conflict {
				return errConflict
			}
			var count int
			if err = tx.QueryRowContext(ctx, "SELECT count(*) FROM hosts WHERE revoked_at IS NULL").Scan(&count); err != nil {
				return err
			}
			if count >= s.cfg.MaxHosts {
				return errCapacity
			}
			id = "host_" + randomHex(16)
			if _, err = tx.ExecContext(ctx, `INSERT INTO hosts(host_id,space_id,name,noise_pub_key,secret_hash,status,created_at)
                VALUES(?,?,?,?,?,'staging',?)`, id, s.space, name, pub, secretHash, now); err != nil {
				return err
			}
		default:
			return err
		}
		if meta != nil {
			if _, err = tx.ExecContext(ctx, `UPDATE hosts SET meta_json=?,attest_token_hash=?,
				host_key_revision=coalesce(host_key_revision,0)+1 WHERE host_id=?`, string(meta), hash, id); err != nil {
				return err
			}
		}
		_, err = tx.ExecContext(ctx, `UPDATE join_tokens SET consumed_by_host_id=?,consumed_noise_pub=?,consumed_secret_hash=? WHERE token_hash=?`, id, pub, secretHash, hash)
		return err
	})
	return id, err
}

// Check the issuer, consumption and current attestation in one snapshot. A
// superseded receipt must never expose metadata from a different ticket.
func (s *store) hostByToken(ctx context.Context, client, hash string) (hostInfo, []byte, error) {
	var h hostInfo
	var meta sql.NullString
	err := s.db.QueryRowContext(ctx, `SELECT `+hostFieldsWithMeta+` FROM hosts
		WHERE space_id=? AND revoked_at IS NULL AND (attest_token_hash=? OR attest_token_hash IS NULL)
		AND host_id=(SELECT consumed_by_host_id FROM join_tokens WHERE token_hash=? AND client_id=? AND space_id=?)`,
		s.space, hash, hash, client, s.space).Scan(&h.ID, &h.Name, &h.Public, &h.Status, &h.Created, &h.Activated, &h.Revoked, &meta)
	if err == sql.ErrNoRows {
		return hostInfo{}, nil, nil
	}
	h.Capabilities = parseHostCapabilities(meta)
	var raw []byte
	if meta.Valid {
		raw = []byte(meta.String)
	}
	return h, raw, err
}

func (s *store) activate(ctx context.Context, id, secret string) (hostInfo, error) {
	var host hostInfo
	err := host.scanWithMeta(s.db.QueryRowContext(ctx, `UPDATE hosts SET status='active',activated_at=coalesce(activated_at,?)
        WHERE host_id=? AND secret_hash=? AND revoked_at IS NULL RETURNING `+hostFieldsWithMeta, time.Now().UnixMilli(), id, hashToken(secret)))
	if err == sql.ErrNoRows {
		return host, errAuth
	}
	return host, err
}

func (s *store) revoke(ctx context.Context, kind, id string) error {
	return s.update(ctx, func(tx *sql.Tx) error {
		stmt := "UPDATE hosts SET status='revoked', revoked_at=coalesce(revoked_at,?) WHERE host_id=?"
		if kind == "clients" {
			if _, err := tx.ExecContext(ctx, "DELETE FROM join_tokens WHERE client_id=? AND consumed_by_host_id IS NULL", id); err != nil {
				return err
			}
			if _, err := tx.ExecContext(ctx, "DELETE FROM client_push_tokens WHERE client_id=?", id); err != nil {
				return err
			}
			stmt = "UPDATE clients SET revoked_at=coalesce(revoked_at,?) WHERE client_id=?"
		}
		r, err := tx.ExecContext(ctx, stmt, time.Now().UnixMilli(), id)
		if err != nil {
			return err
		}
		if n, err := r.RowsAffected(); err != nil {
			return err
		} else if n == 0 {
			return errMissing
		}
		return nil
	})
}

func (s *store) collect(ctx context.Context, now time.Time) error {
	return s.update(ctx, func(tx *sql.Tx) error {
		// The issuer may retrieve a proof long after its ticket has expired.
		if _, err := tx.ExecContext(ctx, "DELETE FROM client_enroll_tokens WHERE julianday(expires_at)<=julianday(?)", now.UTC().Format(time.RFC3339Nano)); err != nil {
			return err
		}
		// Expiry always prevents registration. Retain the latest consumed
		// attestation per live host so a disconnected issuer can still discover it.
		if _, err := tx.ExecContext(ctx, `DELETE FROM join_tokens WHERE expires_at<=?
			AND NOT EXISTS (SELECT 1 FROM hosts WHERE host_id=consumed_by_host_id
				AND attest_token_hash=join_tokens.token_hash AND revoked_at IS NULL)`, now.UnixMilli()); err != nil {
			return err
		}
		_, err := tx.ExecContext(ctx, "DELETE FROM hosts WHERE status='staging' AND created_at<=?", now.Add(-time.Duration(s.cfg.StagingSec)*time.Second).UnixMilli())
		return err
	})
}
