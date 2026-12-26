package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func admin(args []string, out io.Writer) error {
	cmd, args := args[0], args[1:]
	if cmd == "space" && len(args) > 0 {
		cmd, args = args[0], args[1:]
	}
	flags := flag.NewFlagSet(cmd, flag.ContinueOnError)
	path := flags.String("config", "moshi-relay.yaml", "YAML configuration file")
	var name, dir, since string
	var grace time.Duration
	switch cmd {
	case "init-space":
		flags.StringVar(&name, "name", "", "Space name")
	case "backup":
		flags.StringVar(&dir, "out", "", "empty backup directory")
	case "rotate-key":
		flags.DurationVar(&grace, "grace", 24*time.Hour, "previous key lifetime")
	case "emergency-lockdown":
		flags.StringVar(&since, "since", "", "RFC3339 audit start (default all)")
	default:
		return errors.New("expected space rotate-key or space emergency-lockdown")
	}
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 || grace < 0 {
		return errors.New("invalid arguments")
	}
	cfg, err := loadConfig(*path)
	if err != nil {
		return err
	}
	if !cfg.Uplink.Enabled {
		return errors.New("enable uplink in the configuration first")
	}
	enc := json.NewEncoder(out)
	if cmd == "init-space" {
		// Bootstrap TLS before the database or marker makes this an existing relay.
		if cfg.TLS.Mode == "self-signed" {
			if _, _, err := relayTLS(cfg, false); err != nil {
				return err
			}
		}
		id, key, err := initSpace(cfg.Uplink, name)
		if err != nil {
			return err
		}
		return enc.Encode(map[string]string{"space_id": id, "space_key": key})
	}
	s, err := openStore(cfg.Uplink)
	if err != nil {
		return err
	}
	defer s.db.Close()
	switch cmd {
	case "backup":
		return backup(s, cfg.TLS.CertDir, *path, dir)
	case "rotate-key":
		key := randomHex(32)
		// Recovery from lockdown must never restore grace for a compromised key.
		_, err = s.db.Exec(`UPDATE spaces SET previous_key_hash=CASE WHEN enrollment_paused=0 THEN space_key_hash END,
            previous_key_grace_until=CASE WHEN enrollment_paused=0 THEN ? END,space_key_hash=?,enrollment_paused=0
            WHERE space_id=?`, time.Now().Add(grace).UnixMilli(), hashToken(key), s.space)
		if err != nil {
			return err
		}
		return enc.Encode(map[string]string{"space_id": s.space, "space_key": key})
	default:
		var start int64
		if since != "" {
			t, err := time.Parse(time.RFC3339, since)
			if err != nil {
				return err
			}
			start = t.UnixMilli()
		}
		return s.lockdown(start, enc)
	}
}

func (s *store) lockdown(start int64, enc *json.Encoder) error {
	ctx := context.Background()
	var clients []clientInfo
	var hosts []hostInfo
	err := s.update(ctx, func(tx *sql.Tx) error {
		if _, err := tx.Exec("UPDATE spaces SET enrollment_paused=1,previous_key_hash=NULL,previous_key_grace_until=NULL"); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM join_tokens WHERE consumed_by_host_id IS NULL"); err != nil {
			return err
		}
		if s.version >= 3 {
			if _, err := tx.Exec("DELETE FROM client_enroll_tokens WHERE consumed_at IS NULL"); err != nil {
				return err
			}
		}
		var err error
		if clients, err = listClients(ctx, tx, start); err != nil {
			return err
		}
		hosts, err = listHosts(ctx, tx, start, false, s.version >= 2)
		return err
	})
	if err != nil {
		return err
	}
	return enc.Encode(map[string]any{"space_id": s.space, "enrollment_paused": true, "clients": clients, "hosts": hosts})
}

func backup(s *store, certDir, path, dir string) error {
	if dir == "" {
		return errors.New("backup requires --out")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	if len(entries) > 0 {
		return errors.New("backup destination must be empty")
	}
	if err = os.Chmod(dir, 0700); err != nil {
		return err
	}
	dst := s.cfg
	dst.SQLitePath = filepath.Join(dir, "relay.db")
	dst.InstanceMetaPath = filepath.Join(dir, "instance.meta")
	if err = writePrivate(dst.SQLitePath, nil); err != nil {
		return err
	}
	if _, err = s.db.Exec("VACUUM INTO ?", dst.SQLitePath); err != nil {
		return err
	}
	for target, src := range map[string]string{dst.InstanceMetaPath: s.cfg.InstanceMetaPath, filepath.Join(dir, "moshi-relay.yaml"): path} {
		data, err := os.ReadFile(src)
		if err != nil {
			return err
		}
		if err = writePrivate(target, data); err != nil {
			return err
		}
	}
	snapshot, err := openStore(dst)
	if err != nil {
		return err
	}
	if err = snapshot.db.Close(); err != nil {
		return err
	}
	if certDir != "" {
		if err = copyCertificates(certDir, filepath.Join(dir, "tls"), s.file); err != nil {
			return err
		}
	}
	return syncDir(dir)
}

// Take the same directory lock as regen-cert. Preserve the relative .current
// link and generation directories without following links to external files.
func copyCertificates(src, dst string, liveDB os.FileInfo) error {
	d, err := os.Open(src)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer d.Close()
	if err = syscall.Flock(int(d.Fd()), syscall.LOCK_SH); err != nil {
		return err
	}
	root, err := filepath.EvalSymlinks(src)
	if err != nil {
		return err
	}
	root, err = filepath.Abs(root)
	if err != nil {
		return err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(dst))
	if err != nil {
		return err
	}
	parent, err = filepath.Abs(parent)
	if err != nil {
		return err
	}
	if rel, err := filepath.Rel(root, parent); err != nil || filepath.IsLocal(rel) {
		return errors.New("backup destination inside TLS directory")
	}
	return filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		target := filepath.Join(dst, rel)
		switch {
		case d.IsDir():
			return os.Mkdir(target, 0700)
		case d.Type()&os.ModeSymlink != 0:
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			if !filepath.IsLocal(link) || strings.Contains(link, "..") {
				return errors.New("invalid certificate link")
			}
			return os.Symlink(link, target)
		case d.Type().IsRegular():
			info, err := d.Info()
			if err != nil {
				return err
			}
			if os.SameFile(info, liveDB) {
				return errors.New("keep sqlite_path outside tls.cert_dir")
			}
			b, err := os.ReadFile(path)
			if err != nil {
				return err
			}
			return writePrivate(target, b)
		default:
			return errors.New("unexpected TLS directory entry")
		}
	})
}
