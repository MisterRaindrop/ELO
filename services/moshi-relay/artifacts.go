package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	maxArtifactSize       = 32 << 20
	cacheBytes            = 128 << 20
	cacheFiles            = 8
	transferTimeout       = 120 * time.Second
	artifactTouchInterval = 30 * time.Second
)

type artifactCache struct {
	root      *os.Root
	mu        sync.RWMutex               // Only publication and eviction require exclusive access.
	access    map[string]*artifactAccess // At most cacheFiles entries, rebuilt at eviction.
	downloads chan struct{}
	uploads   chan struct{}
}

// Readers hold the cache read lock until the file identity is checked and
// the touch recorded. Slow clients keep only their own file descriptor.
type artifactAccess struct {
	mu              sync.Mutex
	info            os.FileInfo
	last, persisted time.Time
}

func (a *artifactAccess) matches(info os.FileInfo) bool {
	return a != nil && a.info != nil && os.SameFile(a.info, info) && a.info.Size() == info.Size()
}

func (c *artifactCache) touch(hash string, info os.FileInfo) error {
	a := c.access[hash]
	if a == nil { // A file added externally, accounted for at the next eviction.
		now := time.Now()
		return c.root.Chtimes(hash, now, now)
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	now := time.Now()
	if !a.matches(info) || now.Sub(a.persisted) >= artifactTouchInterval {
		if err := c.root.Chtimes(hash, now, now); err != nil {
			return err
		}
		a.info, a.persisted = info, now
	}
	a.last = now
	return nil
}

func artifactHash(name string) bool {
	_, ok := parseHash(name)
	return len(name) == 64 && ok
}

func openArtifacts(opts uplinkSettings) (*artifactCache, error) {
	dir := opts.ArtifactsDir
	if dir == "" {
		dir = filepath.Join(filepath.Dir(opts.SQLitePath), "artifacts")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	info, err := os.Lstat(filepath.Clean(dir))
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("artifacts_dir must be a directory, not a symlink")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	opened, err := root.Stat(".")
	if err != nil || !os.SameFile(info, opened) {
		root.Close()
		return nil, errors.New("artifacts_dir changed during startup")
	}
	c := &artifactCache{root: root, downloads: make(chan struct{}, 8), uploads: make(chan struct{}, 8)}
	if err = c.makeRoom("", 0); err != nil {
		root.Close()
		return nil, err
	}
	return c, nil
}

// At startup, reap incomplete uploads. At publication, account for the new
// file before rename, excluding any copy it replaces. Open GETs keep their fd.
func (c *artifactCache) makeRoom(hash string, size int64) error {
	entries, err := fs.ReadDir(c.root.FS(), ".")
	if err != nil {
		return err
	}
	var files []os.FileInfo
	limit := cacheFiles
	if hash != "" {
		limit--
	}
	for _, entry := range entries {
		name := entry.Name()
		if suffix, ok := strings.CutPrefix(name, ".upload-"); hash == "" && ok && len(suffix) == 32 && entry.Type().IsRegular() {
			if _, err := hex.DecodeString(suffix); err != nil {
				continue
			}
			if err := c.root.Remove(name); err != nil {
				return err
			}
			continue
		}
		if !artifactHash(name) || name == hash || !entry.Type().IsRegular() {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if info.Size() > maxArtifactSize {
			if err := c.root.Remove(name); err != nil {
				return err
			}
			continue
		}
		files = append(files, info)
		size += info.Size()
	}
	lastUse := func(info os.FileInfo) time.Time {
		if a := c.access[info.Name()]; a.matches(info) && a.last.After(info.ModTime()) {
			return a.last
		}
		return info.ModTime()
	}
	sort.SliceStable(files, func(i, j int) bool { return lastUse(files[i]).Before(lastUse(files[j])) })
	for len(files) > limit || size > cacheBytes {
		if err := c.root.Remove(files[0].Name()); err != nil {
			return err
		}
		size -= files[0].Size()
		files = files[1:]
	}
	next := make(map[string]*artifactAccess, cacheFiles)
	for _, info := range files {
		a := c.access[info.Name()]
		if !a.matches(info) {
			a = &artifactAccess{}
		}
		next[info.Name()] = a
	}
	c.access = next
	return nil
}

func (c *artifactCache) open(hash string) (*os.File, int64, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	info, err := c.root.Lstat(hash)
	if err != nil && !os.IsNotExist(err) {
		return nil, 0, err
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxArtifactSize {
		return nil, 0, errMissing
	}
	f, err := c.root.OpenFile(hash, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, 0, err
	}
	// Root confines path resolution. Also disallow links within the cache
	// and refuse an inode swap between Lstat and open.
	actual, err := f.Stat()
	if err != nil || !os.SameFile(actual, info) || actual.Size() > maxArtifactSize {
		f.Close()
		return nil, 0, errMissing
	}
	if err := c.touch(hash, actual); err != nil {
		f.Close()
		return nil, 0, err
	}
	return f, actual.Size(), nil
}

func (c *artifactCache) publish(tmp, hash string, size int64) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if info, err := c.root.Lstat(hash); err == nil {
		if !info.Mode().IsRegular() {
			return errMissing
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	if err := c.makeRoom(hash, size); err != nil {
		return err
	}
	if err := c.root.Rename(tmp, hash); err != nil {
		return err
	}
	c.access[hash] = &artifactAccess{}
	return nil
}

func (u *uplink) artifactAPI(w http.ResponseWriter, r *http.Request, token, hash string) {
	if _, err := u.store.client(r.Context(), token); err != nil {
		u.reject(w, r, err)
		return
	}
	if !artifactHash(hash) || r.URL.EscapedPath() != r.URL.Path {
		fail(w, 404, "not_found")
		return
	}
	switch r.Method {
	case "HEAD":
		u.serveArtifact(w, r, hash)
	case "PUT":
		u.upload(w, r, token, hash)
	default:
		fail(w, 405, "method_not_allowed")
	}
}

func (u *uplink) upload(w http.ResponseWriter, r *http.Request, token, hash string) {
	c := u.artifacts
	if r.ContentLength > maxArtifactSize {
		fail(w, 413, "artifact_too_large")
		return
	}
	select {
	case c.uploads <- struct{}{}:
		defer func() { <-c.uploads }()
	default:
		fail(w, 429, "capacity_exceeded")
		return
	}
	rc := http.NewResponseController(w)
	deadline := time.Now().Add(transferTimeout)
	_ = rc.SetReadDeadline(deadline)
	_ = rc.SetWriteDeadline(deadline)
	tmp := ".upload-" + randomHex(16)
	f, err := c.root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		u.reject(w, r, err)
		return
	}
	defer c.root.Remove(tmp)
	sum := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, sum), http.MaxBytesReader(w, r.Body, maxArtifactSize))
	if err != nil {
		f.Close()
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			fail(w, 413, "artifact_too_large")
		} else {
			u.reject(w, r, err)
		}
		return
	}
	if hex.EncodeToString(sum.Sum(nil)) != hash {
		f.Close()
		fail(w, 400, "digest_mismatch")
		return
	}
	if err := errors.Join(f.Chmod(0644), f.Close()); err != nil {
		u.reject(w, r, err)
		return
	}
	// Recheck after a slow upload, without blocking revocation on the body.
	u.gate.RLock()
	if _, err = u.store.client(r.Context(), token); err == nil {
		err = c.publish(tmp, hash, n)
	}
	u.gate.RUnlock()
	if err != nil {
		u.reject(w, r, err)
		return
	}
	respond(w, 200, map[string]bool{"ok": true})
}

func (u *uplink) download(w http.ResponseWriter, r *http.Request, hash string) {
	if r.Method != "GET" {
		fail(w, 405, "method_not_allowed")
		return
	}
	u.mu.Lock()
	allowed := u.downloadIPs.allow(u.cfg.clientIP(r), time.Now(), u.cfg.Limits.IPPerMinute)
	u.mu.Unlock()
	if !allowed {
		fail(w, 429, "rate_limited")
		return
	}
	if !artifactHash(hash) || r.URL.EscapedPath() != r.URL.Path {
		fail(w, 404, "not_found")
		return
	}
	if u.artifacts == nil {
		u.reject(w, r, errUnavailable)
		return
	}
	select {
	case u.artifacts.downloads <- struct{}{}:
		defer func() { <-u.artifacts.downloads }()
	default:
		fail(w, 429, "capacity_exceeded")
		return
	}
	if err := u.store.health(r.Context()); err != nil {
		u.reject(w, r, err)
		return
	}
	u.serveArtifact(w, r, hash)
}

func (u *uplink) serveArtifact(w http.ResponseWriter, r *http.Request, hash string) {
	f, size, err := u.artifacts.open(hash)
	if err != nil {
		u.reject(w, r, err)
		return
	}
	defer f.Close()
	if r.Method == "GET" {
		// Override the control API's 10s WriteTimeout only for this response.
		_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(transferTimeout))
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(size, 10))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(200)
	if r.Method == "GET" {
		_, _ = io.CopyN(w, f, size)
	}
}
