package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"syscall"
	"testing"
)

// Reconstruct the old schemas with an active host and a v2 attestation.
func legacyStore(t *testing.T, version int) (*config, string) {
	t.Helper()
	cfg, path := v2Config(t)
	_, key, err := initSpace(cfg.Uplink, "existing")
	check(t, err)
	s := openTestStore(t, cfg.Uplink)
	if s.version != 4 {
		t.Fatal("init-space did not initialize v4")
	}
	client, _, err := s.enroll(t.Context(), key, "mac", "mac")
	check(t, err)
	token, _, err := s.issueJoin(t.Context(), client)
	check(t, err)
	host, err := s.register(t.Context(), token, "host", "pub", digest("secret"))
	check(t, err)
	_, err = s.activate(t.Context(), host, "secret")
	check(t, err)
	_, err = s.db.Exec("DROP TABLE client_push_tokens; UPDATE schema_migrations SET version=3")
	check(t, err)
	if version < 3 {
		_, err = s.db.Exec(`
		DROP TABLE owner_recovery_nonces;
		DROP TABLE pairing_proofs;
		DROP TABLE client_enroll_tokens;
		ALTER TABLE spaces DROP COLUMN owner_pub;
		ALTER TABLE spaces DROP COLUMN root_epoch;
		ALTER TABLE spaces DROP COLUMN owner_client_id;
		ALTER TABLE spaces DROP COLUMN roster_version;
		ALTER TABLE spaces DROP COLUMN signed_roster_json;
		UPDATE schema_migrations SET version=2;`)
		check(t, err)
	} else {
		_, err = s.db.Exec("UPDATE spaces SET owner_pub='owner',root_epoch=2,owner_client_id=?,roster_version=7,signed_roster_json='{}'", client)
		check(t, err)
	}
	if version >= 2 {
		_, err = s.db.Exec(`UPDATE hosts SET meta_json='{"arch":"arm64"}',attest_token_hash='receipt',host_key_revision=4`)
	} else {
		_, err = s.db.Exec(`
		DROP INDEX hosts_by_token;
		ALTER TABLE hosts DROP COLUMN meta_json;
		ALTER TABLE hosts DROP COLUMN attest_token_hash;
		ALTER TABLE hosts DROP COLUMN host_key_revision;
		UPDATE schema_migrations SET version=1;`)
	}
	check(t, err)
	check(t, s.db.Close())
	return cfg, path
}

func checkLegacy(t *testing.T, opts uplinkSettings, version int) {
	t.Helper()
	s := openTestStore(t, opts)
	defer s.db.Close()
	var cols, hosts int
	check(t, s.db.QueryRow("SELECT count(*) FROM pragma_table_info('hosts')").Scan(&cols))
	check(t, s.db.QueryRow("SELECT count(*) FROM hosts WHERE status='active' AND name='host'").Scan(&hosts))
	wantCols := 9
	if version >= 2 {
		wantCols = 12
	}
	var objects int
	check(t, s.db.QueryRow(`SELECT (SELECT count(*) FROM pragma_table_info('spaces') WHERE name IN
		('owner_pub','root_epoch','owner_client_id','roster_version','signed_roster_json')) +
		(SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('client_enroll_tokens','pairing_proofs','owner_recovery_nonces'))`).Scan(&objects))
	wantObjects := 0
	if version == 3 {
		wantObjects = 8
	}
	var tokens int
	check(t, s.db.QueryRow("SELECT count(*) FROM sqlite_schema WHERE tbl_name='client_push_tokens'").Scan(&tokens))
	if s.version != version || cols != wantCols || hosts != 1 || objects != wantObjects || tokens != 0 {
		t.Fatalf("expected intact v%d, got version=%d columns=%d hosts=%d v3 objects=%d v4 objects=%d", version, s.version, cols, hosts, objects, tokens)
	}
}

func TestV2MigrationOnlyUnderLiveLock(t *testing.T) {
	for _, version := range []int{1, 2, 3} {
		t.Run(fmt.Sprintf("v%d-to-v4", version), func(t *testing.T) {
			checkLiveMigration(t, version)
		})
	}
}

func checkLiveMigration(t *testing.T, version int) {
	cfg, path := legacyStore(t, version)
	opts := cfg.Uplink
	bak := fmt.Sprintf("%s.v%d.bak", opts.SQLitePath, version)
	dir := t.TempDir()
	check(t, admin([]string{"backup", "--config", path, "--out", dir}, io.Discard))
	check(t, admin([]string{"space", "rotate-key", "--config", path}, io.Discard))
	snapshot := opts
	snapshot.SQLitePath = filepath.Join(dir, "relay.db")
	snapshot.InstanceMetaPath = filepath.Join(dir, "instance.meta")
	checkLegacy(t, snapshot, version)
	lock, err := os.Open(opts.InstanceMetaPath)
	check(t, err)
	defer lock.Close()
	check(t, syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB))
	h := newHub(cfg)
	check(t, h.shutdown(context.Background()))
	if h.v2.store != nil {
		t.Fatal("unlocked second relay")
	}
	checkLegacy(t, opts, version)
	if _, err = os.Stat(bak); !os.IsNotExist(err) {
		t.Fatal("CLI or second relay backed up the database")
	}
	check(t, lock.Close())
	h = newHub(cfg)
	defer h.shutdown(context.Background())
	s := h.v2.store
	if s == nil || s.version != 4 {
		t.Fatal("live migration failed")
	}
	var count int
	check(t, s.db.QueryRow(`SELECT count(*) FROM pragma_index_info('client_push_tokens_space') WHERE name='space_id'`).Scan(&count))
	if count != 1 {
		t.Fatal("missing push space index")
	}
	check(t, s.db.QueryRow(`SELECT count(*) FROM pragma_foreign_key_list('client_push_tokens')
		WHERE "table"='clients' AND "from"='client_id' AND "to"='client_id' AND on_delete='CASCADE'`).Scan(&count))
	if count != 1 {
		t.Fatal("missing push token foreign key")
	}
	if version < 3 {
		check(t, s.db.QueryRow(`SELECT count(*) FROM spaces WHERE owner_pub IS NULL AND root_epoch=0 AND
			owner_client_id IS NULL AND roster_version=0 AND signed_roster_json IS NULL`).Scan(&count))
	} else {
		check(t, s.db.QueryRow(`SELECT count(*) FROM spaces WHERE owner_pub='owner' AND root_epoch=2 AND
			owner_client_id=(SELECT client_id FROM clients) AND roster_version=7 AND signed_roster_json='{}'`).Scan(&count))
	}
	if count != 1 {
		t.Fatal("unexpected owner or roster after migration")
	}
	if version == 1 {
		check(t, s.db.QueryRow(`SELECT count(*) FROM hosts WHERE status='active' AND meta_json IS NULL AND
			attest_token_hash IS NULL AND host_key_revision IS NULL`).Scan(&count))
	} else {
		check(t, s.db.QueryRow(`SELECT count(*) FROM hosts WHERE status='active' AND meta_json='{"arch":"arm64"}' AND
			attest_token_hash='receipt' AND host_key_revision=4`).Scan(&count))
	}
	if count != 1 {
		t.Fatal("migration changed existing host")
	}
	check(t, s.db.QueryRow("SELECT count(*) FROM pragma_index_list('hosts') WHERE name='hosts_by_token' AND partial=1").Scan(&count))
	if count != 1 {
		t.Fatal("missing partial token index")
	}
	info, err := os.Stat(bak)
	check(t, err)
	if info.Mode() != 0600 {
		t.Fatal(info.Mode())
	}
	snapshot = opts
	snapshot.SQLitePath = bak
	checkLegacy(t, snapshot, version)
	for _, v := range []int{1, 2, 3, 4} {
		if _, err := os.Stat(fmt.Sprintf("%s.v%d.bak", opts.SQLitePath, v)); v != version && !os.IsNotExist(err) {
			t.Fatal("unexpected intermediate backup")
		}
	}
	check(t, h.shutdown(context.Background()))
	again := newHub(cfg)
	defer again.shutdown(context.Background())
	after, err := os.Stat(bak)
	check(t, err)
	if again.v2.store == nil || again.v2.store.version != 4 || !os.SameFile(info, after) {
		t.Fatal("v4 restart failed or replaced the backup")
	}
}

func TestV2MigrationFailureRollsBack(t *testing.T) {
	for _, version := range []int{1, 2, 3} {
		for _, step := range []string{"backup", "ddl", "version", "ignored update"} {
			t.Run(fmt.Sprintf("v%d/%s", version, step), func(t *testing.T) {
				cfg, _ := legacyStore(t, version)
				opts := cfg.Uplink
				backup := fmt.Sprintf("%s.v%d.bak", opts.SQLitePath, version)
				s := openTestStore(t, opts)
				var err error
				switch step {
				case "backup":
					err = os.Mkdir(backup, 0700)
				case "ddl":
					if version == 1 {
						_, err = s.db.Exec("CREATE INDEX hosts_by_token ON hosts(name)")
					} else if version == 2 {
						_, err = s.db.Exec("CREATE INDEX pairing_proofs ON hosts(name)")
					} else {
						_, err = s.db.Exec("CREATE INDEX client_push_tokens_space ON hosts(name)")
					}
				case "version":
					_, err = s.db.Exec("CREATE TRIGGER block BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'stop'); END")
				case "ignored update":
					_, err = s.db.Exec("CREATE TRIGGER block BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(IGNORE); END")
				}
				check(t, err)
				check(t, s.db.Close())
				f := startV2(t, cfg, "", nil)
				f.api("GET", "/healthz", "", nil, 503)
				ws := f.ws("/ws?v=1&role=server&serverId=a", "secret-a", 101)
				readEvent(t, ws, "hello_ack")
				checkLegacy(t, opts, version)
				if step != "backup" {
					opts.SQLitePath = backup
					checkLegacy(t, opts, version)
				}
			})
		}
	}
}

func TestV2UnsupportedSchema(t *testing.T) {
	for _, query := range []string{"UPDATE schema_migrations SET version=5", "UPDATE schema_migrations SET version=0", "DROP TABLE pairing_proofs",
		"DROP TABLE client_push_tokens", "DROP INDEX client_push_tokens_space",
		"DELETE FROM schema_migrations", "INSERT INTO schema_migrations VALUES(1)"} {
		cfg, _ := v2Config(t)
		_, _, err := initSpace(cfg.Uplink, "test")
		check(t, err)
		s := openTestStore(t, cfg.Uplink)
		_, err = s.db.Exec(query)
		check(t, err)
		check(t, s.db.Close())
		if reopened, err := openStore(cfg.Uplink); err == nil {
			reopened.db.Close()
			t.Fatal("unexpectedly accepted", query)
		}
	}
}

func TestV2HealthCapabilities(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.APNS = apnsSettings{} })
	got := f.api("GET", "/healthz", "", nil, 200)
	want := map[string]any{"ok": true, "uplink_v": float64(2), "apns_configured": false,
		"capabilities": []any{"artifacts_v1", "by_token_v1", "reattest_v1", "roster_v1", "oob_pair_v1", "push_v1"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatal(got)
	}
}
