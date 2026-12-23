package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

const currentCert = ".current"

func currentTLSGeneration(dir string) (string, error) {
	generation, err := os.Readlink(filepath.Join(dir, currentCert))
	if err != nil {
		return "", err
	}
	if filepath.Base(generation) != generation || generation == "." || generation == ".." {
		return "", errors.New("invalid TLS certificate generation")
	}
	// A partial restore may be missing the published links or their targets.
	for _, name := range []string{"relay-cert.pem", "relay-key.pem"} {
		for _, base := range []string{dir, filepath.Join(dir, generation)} {
			if _, err := os.Stat(filepath.Join(base, name)); err != nil {
				return generation, err
			}
		}
	}
	return generation, nil
}

func allowTLSCreation(cfg *config, generation string, missing error) error {
	if cfg.TLS.AllowRegenerateSelfSigned || os.Getenv("MOSHI_RELAY_REGENERATE_TLS") == "1" {
		return nil
	}
	incomplete := fmt.Errorf("incomplete self-signed TLS (%w): restore the original TLS directory including .current, relay-cert.pem and relay-key.pem, or set MOSHI_RELAY_REGENERATE_TLS=1 to replace the certificate and re-pin all clients", missing)
	if generation != "" {
		return incomplete
	}
	for _, path := range []string{cfg.Uplink.SQLitePath, cfg.Uplink.InstanceMetaPath} {
		if _, err := os.Lstat(path); err == nil {
			return fmt.Errorf("existing relay state at %s: %w", path, incomplete)
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}

func relayTLS(cfg *config, regenerate bool) (*tls.Config, string, error) {
	settings := cfg.TLS
	dir := settings.CertDir
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, "", err
	}
	directory, err := os.Open(dir)
	if err != nil {
		return nil, "", err
	}
	defer directory.Close()
	if err := directory.Chmod(0700); err != nil {
		return nil, "", err
	}
	// Hold the directory lock through load and regeneration so a reader cannot
	// resolve a generation that another process is about to remove.
	for {
		err := syscall.Flock(int(directory.Fd()), syscall.LOCK_EX)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.EINTR) {
			return nil, "", err
		}
	}
	previous, err := currentTLSGeneration(dir)
	if err != nil {
		if !errors.Is(err, os.ErrNotExist) {
			return nil, "", err
		}
		if !regenerate {
			if err := allowTLSCreation(cfg, previous, err); err != nil {
				return nil, "", err
			}
		}
	}
	generation := previous
	if regenerate || err != nil {
		generation, err = writeCertificate(settings, previous != "")
		if err != nil {
			return nil, "", err
		}
	}
	keyPath := filepath.Join(dir, generation, "relay-key.pem")
	key, err := os.Lstat(keyPath)
	if err != nil {
		return nil, "", err
	}
	if key.Mode() != 0600 {
		return nil, "", errors.New("relay TLS private key must be a regular file with mode 0600")
	}
	pair, err := tls.LoadX509KeyPair(filepath.Join(dir, generation, "relay-cert.pem"), keyPath)
	if err != nil {
		return nil, "", err
	}
	for _, ip := range settings.PublicIPs {
		if err := pair.Leaf.VerifyHostname(ip); err != nil {
			return nil, "", fmt.Errorf("configured public IP absent from TLS certificate: %w", err)
		}
	}
	if now := time.Now(); now.Before(pair.Leaf.NotBefore) || !now.Before(pair.Leaf.NotAfter) {
		return nil, "", errors.New("relay TLS certificate is outside its validity period")
	}
	hash := sha256.Sum256(pair.Certificate[0])
	fingerprint := hex.EncodeToString(hash[:])
	file, err := os.ReadFile(filepath.Join(dir, generation, "fingerprint.txt"))
	if err != nil || string(file) != fingerprint+"\n" {
		return nil, "", errors.New("invalid TLS fingerprint file")
	}
	if previous != generation && strings.HasPrefix(previous, ".cert-") {
		if err := errors.Join(os.RemoveAll(filepath.Join(dir, previous)), syncDir(dir)); err != nil {
			return nil, "", err
		}
	}
	return &tls.Config{Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS13,
		NextProtos: []string{"http/1.1"}, SessionTicketsDisabled: true}, fingerprint, nil
}

func writeCertificate(settings tlsSettings, regenerate bool) (string, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return "", err
	}
	serial, err := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return "", err
	}
	now := time.Now()
	leaf := &x509.Certificate{
		SerialNumber: serial.Add(serial, big.NewInt(1)), NotBefore: now.Add(-5 * time.Minute), NotAfter: now.AddDate(10, 0, 0),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}
	for _, ip := range settings.PublicIPs {
		leaf.IPAddresses = append(leaf.IPAddresses, net.ParseIP(ip))
	}
	der, err := x509.CreateCertificate(rand.Reader, leaf, leaf, &key.PublicKey, key)
	if err != nil {
		return "", err
	}
	privateDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return "", err
	}
	dir := settings.CertDir
	stage, err := os.MkdirTemp(dir, ".cert-")
	if err != nil {
		return "", err
	}
	committed := false
	defer func() {
		if !committed {
			_ = os.RemoveAll(stage)
		}
	}()
	digest := sha256.Sum256(der)
	files := map[string][]byte{
		"relay-cert.pem":  pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		"relay-key.pem":   pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: privateDER}),
		"fingerprint.txt": []byte(hex.EncodeToString(digest[:]) + "\n"),
	}
	for name, data := range files {
		file, err := os.OpenFile(filepath.Join(stage, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if err != nil {
			return "", err
		}
		_, writeErr := file.Write(data)
		if err := errors.Join(writeErr, file.Sync(), file.Close()); err != nil {
			return "", err
		}
		target := filepath.Join(currentCert, name)
		link := filepath.Join(dir, name)
		if err := os.Symlink(target, link); err != nil {
			if existing, readErr := os.Readlink(link); readErr != nil || existing != target {
				return "", err
			}
		}
	}
	if err := syncDir(stage); err != nil {
		return "", err
	}
	generation := filepath.Base(stage)
	current := filepath.Join(dir, currentCert)
	if !regenerate {
		if err := os.Symlink(generation, current); err != nil {
			if errors.Is(err, os.ErrExist) {
				return currentTLSGeneration(dir)
			}
			return "", err
		}
	} else {
		next := filepath.Join(dir, generation+".next")
		if err := os.Symlink(generation, next); err != nil {
			return "", err
		}
		defer os.Remove(next)
		if err := os.Rename(next, current); err != nil {
			return "", err
		}
	}
	committed = true
	return generation, syncDir(dir)
}

func syncDir(path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	return errors.Join(file.Sync(), file.Close())
}

type limitListener struct {
	net.Listener
	trusted atomic.Pointer[proxySet]
	slots   chan struct{}
	perIP   int
	mu      sync.Mutex
	byIP    map[netip.Addr]int
}

type proxySet []netip.Prefix

func (l *limitListener) updateTrust(cfg *config) {
	var proxies proxySet
	if cfg.TLS.Mode == "behind-proxy" && cfg.Uplink.Enabled {
		proxies = cfg.trusted
	}
	l.trusted.Store(&proxies)
}

// A trusted peer consumes only a global slot. Capture this decision for
// Close, even when a reload changes trust while a socket is open.
func (l *limitListener) bucket(addr netip.Addr) netip.Addr {
	addr = addr.WithZone("").Unmap()
	if prefixes := l.trusted.Load(); prefixes != nil {
		for _, prefix := range *prefixes {
			if prefix.Contains(addr) {
				return netip.Addr{}
			}
		}
	}
	return clientIPBucket(addr)
}

type limitedConn struct {
	net.Conn
	release func()
	once    sync.Once
}

func (c *limitedConn) Close() error {
	err := c.Conn.Close()
	c.once.Do(c.release)
	return err
}

func (l *limitListener) Accept() (net.Conn, error) {
	for {
		c, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		remote, _ := netip.ParseAddrPort(c.RemoteAddr().String())
		ip := l.bucket(remote.Addr())
		if l.acquire(ip) {
			return &limitedConn{Conn: c, release: func() { l.release(ip) }}, nil
		}
		_ = c.Close()
	}
}

func (l *limitListener) acquire(ip netip.Addr) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.slots) >= cap(l.slots) || (ip.IsValid() && l.byIP[ip] >= l.perIP) {
		return false
	}
	l.slots <- struct{}{}
	if ip.IsValid() {
		l.byIP[ip]++
	}
	return true
}

func (l *limitListener) release(ip netip.Addr) {
	l.mu.Lock()
	defer l.mu.Unlock()
	<-l.slots
	if !ip.IsValid() {
		return
	}
	l.byIP[ip]--
	if l.byIP[ip] == 0 {
		delete(l.byIP, ip)
	}
}

// Complete handshakes outside http.Server so handshake and header deadlines
// are independent. The outer TCP limiter also bounds these goroutines.
type handshakeListener struct {
	net.Listener
	cancel context.CancelFunc
	ready  chan net.Conn
	done   chan struct{}
}

func newHandshakeListener(listener net.Listener, settings *tls.Config, timeout time.Duration) *handshakeListener {
	ctx, cancel := context.WithCancel(context.Background())
	l := &handshakeListener{Listener: listener, cancel: cancel, ready: make(chan net.Conn), done: make(chan struct{})}
	go func() {
		var handshakes sync.WaitGroup
		defer func() {
			cancel()
			handshakes.Wait()
			close(l.ready)
			close(l.done)
		}()
		var retry time.Duration
		for {
			raw, err := listener.Accept()
			if err != nil {
				var temporary net.Error
				if !errors.As(err, &temporary) || !temporary.Temporary() {
					return
				}
				if retry == 0 {
					retry = 5 * time.Millisecond
				} else {
					retry = min(2*retry, time.Second)
				}
				timer := time.NewTimer(retry)
				select {
				case <-timer.C:
				case <-ctx.Done():
					timer.Stop()
					return
				}
				continue
			}
			retry = 0
			handshakes.Go(func() {
				conn := tls.Server(raw, settings)
				handshake, stop := context.WithTimeout(ctx, timeout)
				defer stop()
				if conn.HandshakeContext(handshake) == nil {
					select {
					case l.ready <- conn:
						return
					case <-handshake.Done():
					}
				}
				_ = conn.Close()
			})
		}
	}()
	return l
}

func (l *handshakeListener) Accept() (net.Conn, error) {
	conn, ok := <-l.ready
	if !ok {
		return nil, net.ErrClosed
	}
	return conn, nil
}

func (l *handshakeListener) Close() error {
	l.cancel()
	err := l.Listener.Close()
	<-l.done
	return err
}
