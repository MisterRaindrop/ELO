package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func v2Config(t *testing.T) (*config, string) {
	t.Helper()
	dir := t.TempDir()
	path := filepath.Join(dir, "relay.yaml")
	check(t, os.WriteFile(path, []byte(fmt.Sprintf(`listen_addr: 127.0.0.1:0
tls: {mode: behind-proxy, cert_dir: %q}
trusted_proxy_cidrs: ["127.0.0.1/32"]
servers: [{server_id: a, server_secret_hash: "sha256:%s"}]
uplink:
  enabled: true
  sqlite_path: %q
  instance_meta_path: %q
`, filepath.Join(dir, "certs"), digest("secret-a"), filepath.Join(dir, "state #1.db"), filepath.Join(dir, "instance.meta"))), 0600))
	cfg, err := loadConfig(path)
	check(t, err)
	return cfg, path
}

func openTestStore(t *testing.T, u uplinkSettings) *store {
	t.Helper()
	s, err := openStore(u)
	check(t, err)
	t.Cleanup(func() { s.db.Close() })
	return s
}

func TestV2ConcurrentRegisterAndGC(t *testing.T) {
	cfg, _ := v2Config(t)
	cfg.Uplink.MaxHosts = 1
	cfg.Uplink.MaxClients = 1
	_, key, err := initSpace(cfg.Uplink, "one")
	check(t, err)
	s := openTestStore(t, cfg.Uplink)
	ctx := t.Context()
	var conns []*sql.Conn
	for range 5 {
		c, err := s.db.Conn(ctx)
		check(t, err)
		conns = append(conns, c)
		for pragma, want := range map[string]string{"foreign_keys": "1", "journal_mode": "wal", "busy_timeout": "5000"} {
			var got string
			check(t, c.QueryRowContext(ctx, "PRAGMA "+pragma).Scan(&got))
			if got != want {
				t.Fatalf("%s = %s", pragma, got)
			}
		}
	}
	for _, c := range conns {
		check(t, c.Close())
	}
	client, _, err := s.enroll(ctx, key, "mac", "client")
	check(t, err)
	if _, _, err := s.enroll(ctx, key, "other", "two"); err != errCapacity {
		t.Fatal(err)
	}
	token, expiry, err := s.issueJoin(ctx, client)
	check(t, err)
	if rem := time.Until(time.UnixMilli(expiry)); rem < 599*time.Second || rem > 600*time.Second {
		t.Fatal(rem)
	}
	ids := make(chan string, 32)
	var wg sync.WaitGroup
	for range cap(ids) {
		wg.Go(func() {
			id, err := s.register(ctx, token, "host", "pub", digest("secret"))
			if err != nil {
				t.Error(err)
			}
			ids <- id
		})
	}
	wg.Wait()
	close(ids)
	first := <-ids
	if !strings.HasPrefix(first, "host_") || len(first) != len("host_")+32 {
		t.Fatalf("unexpected host_id format: %q", first)
	}
	for id := range ids {
		if id != first || id == "" {
			t.Fatal("registration was not idempotent")
		}
	}
	for _, args := range [][2]string{{"other", digest("secret")}, {"pub", digest("changed")}} {
		if _, err = s.register(ctx, token, "host", args[0], args[1]); err != errConflict {
			t.Fatal(err)
		}
	}
	_, err = s.db.Exec("UPDATE join_tokens SET expires_at=0")
	check(t, err)
	if _, err = s.register(ctx, token, "host", "pub", digest("secret")); err != errAuth {
		t.Fatal(err)
	}
	fresh, _, err := s.issueJoin(ctx, client)
	check(t, err)
	if _, err = s.register(ctx, fresh, "host", "two", digest("secret")); err != errCapacity {
		t.Fatal(err)
	}
	retry, err := s.register(ctx, fresh, "host", "pub", digest("secret"))
	check(t, err)
	if retry != first {
		t.Fatal("failed to resume staging")
	}
	check(t, s.collect(ctx, time.Now().Add(23*time.Hour)))
	check(t, s.host(ctx, first, "secret"))
	check(t, s.collect(ctx, time.Now().Add(25*time.Hour)))
	if err = s.host(ctx, first, "secret"); err != errAuth {
		t.Fatal("staging was retained")
	}
	token, _, err = s.issueJoin(ctx, client)
	check(t, err)
	id, err := s.register(ctx, token, "host", "pub", digest("secret"))
	check(t, err)
	host, err := s.activate(ctx, id, "secret")
	check(t, err)
	if host.Activated == nil || host.Status != "active" {
		t.Fatalf("%+v", host)
	}
	check(t, s.collect(ctx, time.Now().Add(48*time.Hour)))
	check(t, s.host(ctx, id, "secret"))
	check(t, s.revoke(ctx, "hosts", id))
	token, _, err = s.issueJoin(ctx, client)
	check(t, err)
	next, err := s.register(ctx, token, "host", "pub", digest("secret"))
	check(t, err)
	if next == id {
		t.Fatal("reused revoked ID")
	}
	check(t, s.revoke(ctx, "clients", client))
	if _, err := s.register(ctx, token, "host", "pub", digest("secret")); err != nil {
		t.Fatal(err)
	}
	_, _, err = s.enroll(ctx, key, "mac", "client")
	check(t, err)
}

func TestV2StorageFailsClosed(t *testing.T) {
	for _, kind := range []string{"missing", "empty", "corrupt", "foreign key", "wrong marker", "missing marker", "live removal", "second relay"} {
		t.Run(kind, func(t *testing.T) {
			cfg, _ := v2Config(t)
			u := cfg.Uplink
			_, _, err := initSpace(u, "one")
			check(t, err)
			switch kind {
			case "missing":
				check(t, os.Remove(u.SQLitePath))
			case "empty":
				check(t, os.Truncate(u.SQLitePath, 0))
			case "corrupt":
				check(t, os.WriteFile(u.SQLitePath, []byte("not SQLite"), 0600))
			case "wrong marker":
				check(t, os.WriteFile(u.InstanceMetaPath, []byte("another"), 0600))
			case "missing marker":
				check(t, os.Remove(u.InstanceMetaPath))
			case "foreign key":
				db, err := openDatabase(u.SQLitePath)
				check(t, err)
				_, err = db.Exec("PRAGMA foreign_keys=OFF; INSERT INTO clients VALUES ('id','missing','client','pub','hash',0,NULL)")
				check(t, err)
				check(t, db.Close())
			case "second relay":
				first := newHub(cfg)
				defer first.shutdown(context.Background())
				if first.v2.store == nil {
					t.Fatal("first relay failed")
				}
			}
			h := newHub(cfg)
			defer h.shutdown(context.Background())
			if kind == "live removal" {
				check(t, os.Remove(u.SQLitePath))
			}
			for _, path := range []string{"/healthz", "/api/v2/clients", "/ws/v2/dial"} {
				rec := httptest.NewRecorder()
				h.ServeHTTP(rec, httptest.NewRequest("GET", path, nil))
				if rec.Code != 503 || !strings.Contains(rec.Body.String(), "relay_storage_unavailable") {
					t.Fatalf("%s: %d %s", path, rec.Code, rec.Body.String())
				}
			}
			if _, _, err = initSpace(u, "other"); err == nil {
				t.Fatal("reinitialized")
			}
			if kind == "missing" || kind == "live removal" {
				if _, err = os.Stat(u.SQLitePath); !errors.Is(err, os.ErrNotExist) {
					t.Fatal("created empty DB")
				}
			}
		})
	}
}

func TestTLSMissingSelfSignedRestore(t *testing.T) {
	t.Setenv("MOSHI_RELAY_REGENERATE_TLS", "")
	for _, state := range []string{"database", "marker"} {
		for _, missing := range []string{"tls", currentCert, "relay-cert.pem", "relay-key.pem", ".current/relay-key.pem"} {
			t.Run(state+"/"+missing, func(t *testing.T) {
				cfg, _ := v2Config(t)
				cfg.TLS.Mode = "self-signed"
				cfg.TLS.PublicIPs = []string{"127.0.0.1"}
				dir := cfg.TLS.CertDir
				if missing != "tls" {
					ln, err := wrapListener(cfg, newLocalListener())
					check(t, err)
					check(t, ln.Close())
					check(t, os.Remove(filepath.Join(dir, missing)))
				}
				path := cfg.Uplink.SQLitePath
				if state == "marker" {
					path = cfg.Uplink.InstanceMetaPath
				}
				check(t, os.WriteFile(path, []byte("existing"), 0600))
				ln, err := wrapListener(cfg, newLocalListener())
				if err == nil {
					ln.Close()
					t.Fatal("started with incomplete TLS state")
				}
				if !strings.Contains(err.Error(), "restore") || !strings.Contains(err.Error(), "MOSHI_RELAY_REGENERATE_TLS=1") {
					t.Fatal(err)
				}
				if missing == "tls" || missing == currentCert {
					if _, err := os.Lstat(filepath.Join(dir, currentCert)); !errors.Is(err, os.ErrNotExist) {
						t.Fatal("published a replacement certificate")
					}
				}
			})
		}
	}
}

func TestTLSExplicitRegenerationOnlyReplacesMissingCertificate(t *testing.T) {
	cfg, _ := v2Config(t)
	cfg.TLS.Mode = "self-signed"
	cfg.TLS.PublicIPs = []string{"127.0.0.1"}
	check(t, os.WriteFile(cfg.Uplink.SQLitePath, []byte("existing"), 0600))
	t.Setenv("MOSHI_RELAY_REGENERATE_TLS", "1")
	_, first, err := relayTLS(cfg, false)
	check(t, err)
	_, again, err := relayTLS(cfg, false)
	check(t, err)
	if again != first {
		t.Fatal("regenerated intact certificate")
	}
	t.Setenv("MOSHI_RELAY_REGENERATE_TLS", "")
	check(t, os.Remove(filepath.Join(cfg.TLS.CertDir, currentCert, "relay-cert.pem")))
	cfg.TLS.AllowRegenerateSelfSigned = true
	_, next, err := relayTLS(cfg, false)
	check(t, err)
	if next == first {
		t.Fatal("did not replace missing certificate")
	}
}

func TestV2AdminBackupRecoveryAndLockdown(t *testing.T) {
	_, path := v2Config(t)
	data, err := os.ReadFile(path)
	check(t, err)
	data = bytes.Replace(data, []byte("mode: behind-proxy"), []byte("mode: self-signed, public_ips: [127.0.0.1]"), 1)
	check(t, os.WriteFile(path, data, 0600))
	cfg, err := loadConfig(path)
	check(t, err)
	cli := func(args ...string) map[string]any {
		t.Helper()
		var out bytes.Buffer
		check(t, admin(append(args, "--config", path), &out))
		var m map[string]any
		if out.Len() > 0 {
			check(t, json.Unmarshal(out.Bytes(), &m))
		}
		return m
	}
	old := cli("init-space", "--name", "test")["space_key"].(string)
	s := openTestStore(t, cfg.Uplink)
	ctx := t.Context()
	_, fp, err := relayTLS(cfg, false)
	check(t, err)
	key := cli("space", "rotate-key", "--grace", "24h")["space_key"].(string)
	client, token, err := s.enroll(ctx, old, "mac", "pub1")
	check(t, err)
	_, _, err = s.enroll(ctx, key, "mac2", "pub2")
	check(t, err)
	_, err = s.db.Exec("UPDATE clients SET created_at=1 WHERE name='mac2'")
	check(t, err)
	join, _, err := s.issueJoin(ctx, client)
	check(t, err)
	host, err := s.register(ctx, join, "server", "host", digest("s"))
	check(t, err)
	pending, _, err := s.issueJoin(ctx, client)
	check(t, err)
	dst := t.TempDir()
	cli("backup", "--out", dst)
	if err = admin([]string{"backup", "--config", path, "--out", dst}, &bytes.Buffer{}); err == nil {
		t.Fatal("overwrote backup")
	}
	check(t, s.revoke(ctx, "hosts", host))
	// Simulate migration from an older snapshot, including replay of a
	// revocation that happened after VACUUM INTO.
	restored := cfg.Uplink
	restored.SQLitePath = filepath.Join(dst, "relay.db")
	restored.InstanceMetaPath = filepath.Join(dst, "instance.meta")
	r := openTestStore(t, restored)
	check(t, r.host(ctx, host, "s"))
	check(t, r.revoke(ctx, "hosts", host))
	if err = r.host(ctx, host, "s"); err != errAuth {
		t.Fatal("revocation replay failed")
	}
	if id, err := r.client(ctx, token); err != nil || id != client {
		t.Fatalf("%s %v", id, err)
	}
	cert := cfg.TLS
	cert.CertDir = filepath.Join(dst, "tls")
	_, second, err := relayTLS(&config{TLS: cert, Uplink: restored}, false)
	check(t, err)
	if second != fp {
		t.Fatal("backup changed certificate")
	}
	_, err = loadConfig(filepath.Join(dst, "moshi-relay.yaml"))
	check(t, err)
	report := cli("space", "emergency-lockdown", "--since", "2001-01-01T00:00:00Z")
	if len(report["hosts"].([]any)) != 1 || len(report["clients"].([]any)) != 1 {
		t.Fatal(report)
	}
	if _, _, err = s.enroll(ctx, key, "third", "pub3"); err != errPaused {
		t.Fatal(err)
	}
	if _, _, err = s.enroll(ctx, old, "third", "pub3"); err != errAuth {
		t.Fatal(err)
	}
	if _, err = s.register(ctx, pending, "pending", "pub3", digest("s")); err != errAuth {
		t.Fatal(err)
	}
	if id, err := s.register(ctx, join, "server", "host", digest("s")); err != nil || id != host {
		t.Fatal("consumed receipt lost")
	}
	newKey := cli("space", "rotate-key")["space_key"].(string)
	if _, _, err = s.enroll(ctx, key, "third", "pub3"); err != errAuth {
		t.Fatal("compromised key restored")
	}
	_, _, err = s.enroll(ctx, newKey, "third", "pub3")
	check(t, err)
	cli("space", "rotate-key", "--grace", "0s")
	if _, _, err = s.enroll(ctx, newKey, "fourth", "pub4"); err != errAuth {
		t.Fatal("zero grace ignored")
	}
}
