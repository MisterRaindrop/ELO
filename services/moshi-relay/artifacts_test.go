package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

const artifactAPI = "/api/v2/artifacts/"

func artifactRequest(f *v2Fixture, method, path, token string, body io.Reader, status int) *httptest.ResponseRecorder {
	f.t.Helper()
	r := httptest.NewRequest(method, path, body)
	if token != "" {
		r.Header.Set("Authorization", "Bearer "+token)
	}
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if w.Code != status || status == 429 && w.Header().Get("Retry-After") == "" {
		f.t.Fatalf("%s %s got %d want %d", method, path, w.Code, status)
	}
	return w
}

func TestV2Artifacts(t *testing.T) {
	f := newV2Fixture(t, nil)
	body := "tarball\x00bytes"
	hash := digest(body)
	path := artifactAPI + hash
	for _, token := range []string{"", "wrong", f.key, "secret"} {
		artifactRequest(f, "HEAD", path, token, nil, 401)
		artifactRequest(f, "PUT", path, token, strings.NewReader(body), 401)
	}
	artifactRequest(f, "HEAD", path, f.token, nil, 404)
	artifactRequest(f, "PUT", path, f.token, strings.NewReader("wrong"), 400)
	artifactRequest(f, "GET", "/dl/"+hash, "", nil, 404)
	artifactRequest(f, "PUT", path, f.token, strings.NewReader(body), 200)
	artifactRequest(f, "PUT", path, f.token, strings.NewReader("bad overwrite"), 400)
	w := artifactRequest(f, "HEAD", path, f.token, nil, 200)
	if w.Body.Len() != 0 || w.Header().Get("Content-Length") != strconv.Itoa(len(body)) {
		t.Fatal(w)
	}
	w = artifactRequest(f, "GET", "/dl/"+hash, "", nil, 200)
	if w.Body.String() != body || w.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatal(w)
	}
	artifactRequest(f, "HEAD", "/dl/"+hash, "", nil, 405)
	artifactRequest(f, "GET", path, f.token, nil, 405)
	dir := filepath.Join(filepath.Dir(f.h.v2.opts.SQLitePath), "artifacts")
	files, err := os.ReadDir(dir)
	check(t, err)
	if len(files) != 1 || files[0].Name() != hash {
		t.Fatal(files)
	}
	info, err := files[0].Info()
	check(t, err)
	if info.Mode() != 0644 {
		t.Fatal(info.Mode())
	}
	for _, name := range []string{"", hash[:63], hash + "0", "sha256:" + hash, strings.ToUpper(hash), "../relay.db",
		"%2e%2e%2frelay.db", "x/" + hash, "%" + hex.EncodeToString([]byte(hash[:1])) + hash[1:]} {
		artifactRequest(f, "GET", "/dl/"+name, "", nil, 404)
		artifactRequest(f, "HEAD", artifactAPI+name, f.token, nil, 404)
		artifactRequest(f, "PUT", artifactAPI+name, f.token, strings.NewReader(body), 404)
	}
	for _, target := range []string{hash, f.h.v2.opts.SQLitePath} {
		link := digest(target)
		check(t, os.Symlink(target, filepath.Join(dir, link)))
		artifactRequest(f, "GET", "/dl/"+link, "", nil, 404)
		artifactRequest(f, "HEAD", artifactAPI+link, f.token, nil, 404)
		artifactRequest(f, "PUT", artifactAPI+link, f.token, strings.NewReader(target), 404)
	}
}

func TestV2ArtifactLRU(t *testing.T) {
	dir := t.TempDir()
	f := newV2Fixture(t, func(c *config) { c.Uplink.ArtifactsDir = dir })
	for i := range 8 {
		data := strconv.Itoa(i)
		hash := digest(data)
		artifactRequest(f, "PUT", artifactAPI+hash, f.token, strings.NewReader(data), 200)
		tm := time.Unix(100+int64(i), 0)
		check(t, os.Chtimes(filepath.Join(dir, hash), tm, tm))
	}
	artifactRequest(f, "GET", "/dl/"+digest("0"), "", nil, 200)
	artifactRequest(f, "HEAD", artifactAPI+digest("1"), f.token, nil, 200)
	artifactRequest(f, "PUT", artifactAPI+digest("8"), f.token, strings.NewReader("8"), 200)
	artifactRequest(f, "GET", "/dl/"+digest("2"), "", nil, 404)
	for i := range 9 {
		if i != 2 {
			artifactRequest(f, "HEAD", artifactAPI+digest(strconv.Itoa(i)), f.token, nil, 200)
		}
	}
	// Four sparse files fill the byte budget without allocating 128 MiB.
	for i := range 4 {
		path := filepath.Join(dir, digest(strconv.Itoa(i+3)))
		check(t, os.Truncate(path, 32<<20))
		tm := time.Unix(200+int64(i), 0)
		check(t, os.Chtimes(path, tm, tm))
	}
	artifactRequest(f, "PUT", artifactAPI+digest("9"), f.token, strings.NewReader("9"), 200)
	artifactRequest(f, "HEAD", artifactAPI+digest("3"), f.token, nil, 404)
	artifactRequest(f, "HEAD", artifactAPI+digest("4"), f.token, nil, 200)
	files, err := os.ReadDir(dir)
	check(t, err)
	var size int64
	for _, file := range files {
		info, err := file.Info()
		check(t, err)
		size += info.Size()
	}
	if len(files) > 8 || size > 128<<20 {
		t.Fatalf("files=%d bytes=%d", len(files), size)
	}
}

func TestV2ArtifactStreamingLimit(t *testing.T) {
	f := newV2Fixture(t, nil)
	block := bytes.Repeat([]byte{'x'}, 1<<20)
	var chunks []io.Reader
	sum := sha256.New()
	for range 32 {
		chunks = append(chunks, bytes.NewReader(block))
		sum.Write(block)
	}
	path := artifactAPI + hex.EncodeToString(sum.Sum(nil))
	// MultiReader forces an unknown Content-Length.
	artifactRequest(f, "PUT", path, f.token, io.MultiReader(chunks...), 200)
	for i := range chunks {
		chunks[i] = bytes.NewReader(block)
	}
	artifactRequest(f, "PUT", path, f.token, io.MultiReader(append(chunks, strings.NewReader("!"))...), 413)
	w := artifactRequest(f, "HEAD", path, f.token, nil, 200)
	if w.Header().Get("Content-Length") != strconv.Itoa(32<<20) {
		t.Fatal(w.Header())
	}
	files, err := os.ReadDir(f.h.v2.artifacts.root.Name())
	check(t, err)
	if len(files) != 1 {
		t.Fatal("leaked partial upload")
	}
}

type stalledDownload struct {
	*httptest.ResponseRecorder
	started  chan time.Time
	resume   chan struct{}
	deadline time.Time
}

func (w *stalledDownload) SetWriteDeadline(at time.Time) error {
	w.deadline = at
	return nil
}

func (w *stalledDownload) Write(b []byte) (int, error) {
	w.started <- w.deadline
	<-w.resume
	return w.ResponseRecorder.Write(b)
}

func TestV2ArtifactDownloadIsolation(t *testing.T) {
	f := newV2Fixture(t, func(c *config) { c.Limits.IPPerMinute = 10 })
	hash := digest("body")
	artifactRequest(f, "PUT", artifactAPI+hash, f.token, strings.NewReader("body"), 200)
	started, resume := make(chan time.Time, 8), make(chan struct{})
	var wg sync.WaitGroup
	release := sync.OnceFunc(func() { close(resume); wg.Wait() })
	defer release()
	before := time.Now()
	for range 8 {
		wg.Go(func() {
			w := &stalledDownload{ResponseRecorder: httptest.NewRecorder(), started: started, resume: resume}
			f.h.ServeHTTP(w, httptest.NewRequest("GET", "/dl/"+hash, nil))
			if w.Code != 200 || w.Body.String() != "body" {
				t.Error("download did not complete")
			}
		})
	}
	for range 8 {
		select {
		case deadline := <-started:
			if deadline.Before(before.Add(120*time.Second)) || deadline.After(time.Now().Add(120*time.Second)) {
				t.Fatal(deadline)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("stalled downloads blocked other transfers")
		}
	}
	artifactRequest(f, "GET", "/dl/"+hash, "", nil, 429)
	artifactRequest(f, "HEAD", artifactAPI+hash, f.token, nil, 200)
	release()
	artifactRequest(f, "GET", "/dl/"+hash, "", nil, 200)
	artifactRequest(f, "GET", "/dl/"+hash, "", nil, 429)
	f.api("GET", "hosts", "bad", nil, 401)
}

func TestV2ArtifactCacheStartup(t *testing.T) {
	dir := t.TempDir()
	for i := range 10 {
		check(t, os.WriteFile(filepath.Join(dir, digest(strconv.Itoa(i))), nil, 0644))
	}
	check(t, os.WriteFile(filepath.Join(dir, ".upload-"+randomHex(16)), nil, 0600))
	cfg, path := v2Config(t)
	yaml, err := os.ReadFile(path)
	check(t, err)
	check(t, os.WriteFile(path, append(yaml, []byte("  artifacts_dir: "+strconv.Quote(dir)+"\n")...), 0600))
	cfg, err = loadConfig(path)
	check(t, err)
	cache, err := openArtifacts(cfg.Uplink)
	check(t, err)
	check(t, cache.root.Close())
	files, err := os.ReadDir(dir)
	check(t, err)
	if len(files) != 8 {
		t.Fatal(files)
	}
	cfg.Uplink.ArtifactsDir = filepath.Join(t.TempDir(), "link")
	check(t, os.Symlink(dir, cfg.Uplink.ArtifactsDir))
	if cache, err = openArtifacts(cfg.Uplink); err == nil {
		cache.root.Close()
		t.Fatal("accepted symlink as cache root")
	}
}

func TestV2ArtifactRevokedDuringUpload(t *testing.T) {
	f := newV2Fixture(t, nil)
	other := f.api("POST", "clients/enroll", f.key, map[string]string{"noise_pub_key": digest("other")}, 200)
	body, writer := io.Pipe()
	defer writer.Close()
	defer body.Close()
	hash := digest("upload")
	r := httptest.NewRequest("PUT", artifactAPI+hash, body)
	r.Header.Set("Authorization", "Bearer "+f.token)
	w := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		f.h.ServeHTTP(w, r)
	}()
	// The first chunk has reached the authenticated upload. Neither an
	// unfinished file nor a later revocation may be exposed as a cache hit.
	_, err := io.WriteString(writer, "up")
	check(t, err)
	artifactRequest(f, "GET", "/dl/"+hash, "", nil, 404)
	f.api("DELETE", "clients/"+f.client, other["client_token"].(string), nil, 204)
	_, err = io.WriteString(writer, "load")
	check(t, err)
	check(t, writer.Close())
	<-done
	if w.Code != 401 {
		t.Fatal(w.Code)
	}
	artifactRequest(f, "GET", "/dl/"+hash, "", nil, 404)
}

func TestArtifactConcurrentHitsCoalesceTouchesAndPreserveLRU(t *testing.T) {
	c, err := openArtifacts(uplinkSettings{ArtifactsDir: t.TempDir()})
	check(t, err)
	defer c.root.Close()
	put := func(body string) {
		check(t, os.WriteFile(filepath.Join(c.root.Name(), ".new"), []byte(body), 0600))
		check(t, c.publish(".new", digest(body), int64(len(body))))
	}
	for i := range cacheFiles {
		put(strconv.Itoa(i))
	}
	h := digest("0")
	read := func() {
		f, _, err := c.open(h)
		if err != nil {
			t.Error(err)
			return
		}
		defer f.Close()
		b, err := io.ReadAll(f)
		if err != nil || string(b) != "0" {
			t.Errorf("read %q: %v", b, err)
		}
	}
	read()
	first := c.access[h].persisted
	if first.IsZero() {
		t.Fatal("no initial touch")
	}
	for i := 1; i < cacheFiles; i++ {
		f, _, err := c.open(digest(strconv.Itoa(i)))
		check(t, err)
		f.Close()
	}
	var group sync.WaitGroup
	for range 64 {
		group.Go(read)
	}
	group.Wait()
	if a := c.access[h]; a.persisted != first || !a.last.After(first) {
		t.Fatal("expected coalesced disk touch and refreshed in-memory timestamp")
	}
	put("new")
	if c.access[h] == nil || c.access[digest("1")] != nil || len(c.access) != cacheFiles {
		t.Fatal("eviction ignored recent reads")
	}
}
