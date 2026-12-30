package main

import (
	"bytes"
	"cmp"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"unicode"

	"gopkg.in/yaml.v3"
)

const maxMessage = 65535

type config struct {
	ListenAddr string         `yaml:"listen_addr"`
	TLS        tlsSettings    `yaml:"tls"`
	Proxies    []string       `yaml:"trusted_proxy_cidrs"`
	Limits     limits         `yaml:"limits"`
	Servers    []serverSpec   `yaml:"servers"`
	Uplink     uplinkSettings `yaml:"uplink"`
	APNS       apnsSettings   `yaml:"apns"`
	TURN       turnSettings   `yaml:"turn"`

	trusted []netip.Prefix
	secrets map[string][32]byte
}

const maxTURNTTL = 600

type turnSettings struct {
	Enabled                    bool     `yaml:"enabled"`
	URLs                       []string `yaml:"urls"`
	Realm                      string   `yaml:"realm"`
	SecretPath                 string   `yaml:"secret_path"`
	SecretEnv                  string   `yaml:"secret_env"`
	TTLSec                     int      `yaml:"ttl_sec"`
	MaxActiveSessionsPerServer int      `yaml:"max_active_sessions_per_server"`
	RateLimitPerMin            int      `yaml:"rate_limit_per_min"`

	secret []byte
}

var (
	turnHost        = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9.-]*$`)
	turnHex         = regexp.MustCompile(`^[0-9a-fA-F]+$`)
	turnPlaceholder = regexp.MustCompile(`(?i)[<>{}]|replace|change[-_ ]?me|placeholder|example|^your[-_]|^0+$|^static-auth-secret=`)
)

func validTURNURL(raw string) bool {
	scheme, rest, ok := strings.Cut(raw, ":")
	if !ok || (scheme != "turn" && scheme != "turns") {
		return false
	}
	host, query, hasQuery := strings.Cut(rest, "?")
	if hasQuery && query != "transport=udp" && query != "transport=tcp" {
		return false
	}
	// TURN URIs have no "//". Parse only the authority, never allow
	// userinfo, paths, arbitrary query fields or fragments in client URLs.
	if strings.ContainsAny(host, "/@#%") || strings.HasSuffix(host, ":") {
		return false
	}
	u, err := url.Parse("//" + host)
	if err != nil || !turnHost.MatchString(u.Hostname()) && net.ParseIP(u.Hostname()) == nil {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.ParseUint(port, 10, 16)
		return err == nil && n > 0
	}
	return true
}

func (t *turnSettings) validate() error {
	t.secret = nil
	if !t.Enabled {
		return nil
	}
	if len(t.URLs) == 0 || !turnHost.MatchString(t.Realm) {
		return errors.New("turn requires urls and a realm")
	}
	for _, raw := range t.URLs {
		if !validTURNURL(raw) {
			return errors.New("invalid TURN URL")
		}
	}
	if t.TTLSec < 1 || t.RateLimitPerMin < 1 || t.MaxActiveSessionsPerServer != 1 {
		return errors.New("turn requires positive ttl_sec and rate_limit_per_min and exactly one active session per server")
	}
	t.TTLSec = min(t.TTLSec, maxTURNTTL)
	if (t.SecretPath == "") == (t.SecretEnv == "") {
		return errors.New("turn requires exactly one of secret_path or secret_env")
	}
	var key []byte
	if t.SecretPath != "" {
		data, err := os.ReadFile(t.SecretPath)
		if err != nil {
			return errors.New("cannot read TURN secret file")
		}
		key = data
	} else {
		key = []byte(os.Getenv(t.SecretEnv))
	}
	// coturn uses the literal static-auth-secret, including hex characters.
	// Check the encoded length without decoding the key for HMAC.
	key = bytes.TrimSpace(key)
	badHex := turnHex.Match(key) && (len(key) < 64 || len(key)%2 != 0)
	if len(key) < 32 || badHex ||
		turnPlaceholder.Match(key) || bytes.IndexFunc(key, unicode.IsSpace) >= 0 || bytes.IndexFunc(key, unicode.IsControl) >= 0 {
		return errors.New("invalid TURN secret: use at least 32 random bytes (64 hex digits), no placeholders")
	}
	t.secret = key
	return nil
}

type apnsSettings struct {
	KeyPath            string   `yaml:"key_path"`
	KeyID              string   `yaml:"key_id"`
	TeamID             string   `yaml:"team_id"`
	Topics             []string `yaml:"topics"`
	ProductionEndpoint string   `yaml:"production_endpoint"`
	SandboxEndpoint    string   `yaml:"sandbox_endpoint"`
}

func (a *apnsSettings) defaults() {
	a.KeyPath = cmp.Or(a.KeyPath, os.Getenv("MOSHI_APNS_KEY_PATH"))
	a.KeyID = cmp.Or(a.KeyID, os.Getenv("MOSHI_APNS_KEY_ID"))
	a.TeamID = cmp.Or(a.TeamID, os.Getenv("MOSHI_APNS_TEAM_ID"))
	if a.Topics == nil {
		a.Topics = strings.FieldsFunc(os.Getenv("MOSHI_APNS_TOPICS"), func(r rune) bool {
			return r == ',' || unicode.IsSpace(r)
		})
	}
	endpoint := os.Getenv("MOSHI_APNS_ENDPOINT")
	a.ProductionEndpoint = cmp.Or(a.ProductionEndpoint, endpoint, "https://api.push.apple.com")
	a.SandboxEndpoint = cmp.Or(a.SandboxEndpoint, endpoint, "https://api.sandbox.push.apple.com")
}

var bundleID = regexp.MustCompile(`^(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+$`)

func (a apnsSettings) validate() error {
	for _, topic := range a.Topics {
		if !bundleID.MatchString(topic) {
			return errors.New("invalid APNs topic")
		}
	}
	for _, endpoint := range []string{a.ProductionEndpoint, a.SandboxEndpoint} {
		u, err := url.Parse(endpoint)
		if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
			return errors.New("APNs endpoints require HTTPS without credentials, query or fragment")
		}
	}
	return nil
}

type uplinkSettings struct {
	Enabled          bool   `yaml:"enabled"`
	SQLitePath       string `yaml:"sqlite_path"`
	ArtifactsDir     string `yaml:"artifacts_dir"`
	InstanceMetaPath string `yaml:"instance_meta_path"`
	MaxHosts         int    `yaml:"max_hosts_per_space"`
	MaxClients       int    `yaml:"max_clients_per_space"`
	MaxPairsHost     int    `yaml:"max_pairs_per_host"`
	MaxPairsClient   int    `yaml:"max_pairs_per_client"`
	MaxPairsSpace    int    `yaml:"max_pairs_per_space"`
	PairWriteSec     int    `yaml:"pair_write_timeout_sec"`
	PairWaitSec      int    `yaml:"pair_budget_wait_sec"`
	DrainSec         int    `yaml:"drain_timeout_sec"`
	StagingSec       int    `yaml:"staging_ttl_sec"`
	ReconnectRate    int    `yaml:"control_rate_limit_per_min"`
	DialRate         int    `yaml:"dial_rate_limit_per_min"`
	SpaceControlRate int    `yaml:"space_control_rate_limit_per_min"`
	SpaceDialRate    int    `yaml:"space_dial_rate_limit_per_min"`
}

type tlsSettings struct {
	Mode                      string   `yaml:"mode"`
	PublicIPs                 []string `yaml:"public_ips"`
	CertDir                   string   `yaml:"cert_dir"`
	MinVersion                string   `yaml:"min_version"`
	AllowRegenerateSelfSigned bool     `yaml:"allow_regenerate_self_signed"`
	AllowPlaintextNonLoopback bool     `yaml:"allow_plaintext_non_loopback"`
}

type limits struct {
	TCP          int   `yaml:"max_tcp_conns"`
	TCPPerIP     int   `yaml:"max_tcp_conns_per_ip"`
	Clients      int   `yaml:"max_client_conns_per_server"`
	PerDevice    int   `yaml:"max_client_conns_per_device"`
	HandshakeSec int   `yaml:"tls_handshake_timeout_sec"`
	HeaderSec    int   `yaml:"read_header_timeout_sec"`
	HeaderBytes  int   `yaml:"max_header_bytes"`
	GlobalBytes  int64 `yaml:"global_memory_budget_bytes"`
	ServerBytes  int64 `yaml:"per_server_memory_budget_bytes"`
	PairBytes    int64 `yaml:"per_pair_queued_bytes"`
	WSBytes      int64 `yaml:"ws_read_limit_bytes"`
	IPPerMinute  int   `yaml:"ip_rate_limit_per_min"`
}

// Each v1 control reader can hold one complete allowlist. This reserve is
// independent of the shared v1/v2 data budgets, and bounded by the TCP cap.
func (l limits) controlBytes() int64 { return int64(l.TCP) * l.WSBytes }

type serverSpec struct {
	ID   string `yaml:"server_id"`
	Hash string `yaml:"server_secret_hash"`
}

var identifier = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

func defaultConfig() config {
	return config{
		ListenAddr: "0.0.0.0:8443",
		TLS:        tlsSettings{Mode: "self-signed", CertDir: "./tls", MinVersion: "1.3"},
		TURN:       turnSettings{TTLSec: maxTURNTTL, MaxActiveSessionsPerServer: 1, RateLimitPerMin: 10},
		Uplink: uplinkSettings{SQLitePath: "relay.db", InstanceMetaPath: "instance.meta", MaxHosts: 256, MaxClients: 64,
			MaxPairsHost: 64, MaxPairsClient: 64, MaxPairsSpace: 1024,
			PairWriteSec: 20, PairWaitSec: 20, DrainSec: 15, StagingSec: 86400,
			ReconnectRate: 30, DialRate: 256, SpaceControlRate: 1200, SpaceDialRate: 4096},
		Limits: limits{TCP: 512, TCPPerIP: 32, Clients: 32, PerDevice: 8, HandshakeSec: 10, HeaderSec: 10, HeaderBytes: 8192,
			GlobalBytes: 32 << 20, ServerBytes: 4 << 20, PairBytes: 256 << 10, WSBytes: maxMessage, IPPerMinute: 30},
	}
}

func loadConfig(path string) (*config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	// Choose defaults before strict decoding so even explicit v1-sized
	// values in an uplink configuration are preserved.
	var mode struct {
		Uplink uplinkSettings `yaml:"uplink"`
	}
	if err := yaml.Unmarshal(data, &mode); err != nil {
		return nil, err
	}
	cfg := defaultConfig()
	if mode.Uplink.Enabled {
		cfg.Limits.TCP, cfg.Limits.TCPPerIP = 2048, 256
	}
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	decoder.KnownFields(true)
	if err = decoder.Decode(&cfg); err != nil {
		return nil, err
	}
	if err = decoder.Decode(new(any)); err != io.EOF {
		return nil, errors.New("expected one YAML document")
	}
	if err = cfg.validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

func (c *config) validate() error {
	host, port, err := net.SplitHostPort(c.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen_addr: %w", err)
	}
	if _, err := strconv.ParseUint(port, 10, 16); err != nil {
		return errors.New("listen_addr requires a numeric port")
	}
	if c.TLS.MinVersion != "1.3" {
		return errors.New("tls.min_version must be 1.3")
	}
	switch c.TLS.Mode {
	case "self-signed":
		if c.TLS.CertDir == "" || len(c.TLS.PublicIPs) == 0 {
			return errors.New("self-signed TLS requires cert_dir and public_ips")
		}
	case "behind-proxy":
		addr, _ := netip.ParseAddr(host)
		if !c.TLS.AllowPlaintextNonLoopback && !strings.EqualFold(host, "localhost") && !addr.Unmap().IsLoopback() {
			return errors.New("behind-proxy requires a loopback listen_addr or tls.allow_plaintext_non_loopback")
		}
	default:
		return errors.New("invalid tls.mode")
	}
	ips := map[netip.Addr]bool{}
	for _, ip := range c.TLS.PublicIPs {
		addr, err := netip.ParseAddr(ip)
		if err != nil || addr.Zone() != "" || addr.IsUnspecified() || ips[addr.Unmap()] {
			return errors.New("public_ips must contain distinct IP addresses")
		}
		ips[addr.Unmap()] = true
	}
	c.trusted = nil
	for _, cidr := range c.Proxies {
		prefix, err := netip.ParsePrefix(cidr)
		if err != nil {
			return fmt.Errorf("invalid trusted proxy CIDR: %w", err)
		}
		c.trusted = append(c.trusted, prefix.Masked())
	}
	if u := c.Uplink; u.Enabled {
		c.APNS.defaults()
		if err := c.APNS.validate(); err != nil {
			return err
		}
		if c.TLS.Mode == "behind-proxy" && len(c.trusted) == 0 {
			return errors.New("uplink behind-proxy requires trusted_proxy_cidrs")
		}
		if u.SQLitePath == "" || u.InstanceMetaPath == "" || filepath.Clean(u.SQLitePath) == filepath.Clean(u.InstanceMetaPath) {
			return errors.New("uplink requires distinct sqlite_path and instance_meta_path")
		}
		for _, n := range []int{u.MaxHosts, u.MaxClients, u.MaxPairsHost, u.MaxPairsClient, u.MaxPairsSpace, u.PairWriteSec, u.PairWaitSec, u.DrainSec, u.StagingSec, u.ReconnectRate, u.DialRate, u.SpaceControlRate, u.SpaceDialRate} {
			if n < 1 || n > 1<<30 {
				return errors.New("invalid uplink capacity or timeout")
			}
		}
	}
	l := c.Limits
	if l.TCP < 1 || l.TCPPerIP < 1 || l.Clients < 1 || l.PerDevice < 1 || l.HandshakeSec < 1 || l.HandshakeSec > 3600 ||
		l.HeaderSec < 1 || l.HeaderSec > 3600 || l.HeaderBytes < 512 || l.IPPerMinute < 1 ||
		l.WSBytes != maxMessage || l.PairBytes < l.WSBytes ||
		l.ServerBytes < l.PairBytes || l.GlobalBytes < l.ServerBytes {
		return errors.New("invalid connection, timeout or byte limits")
	}
	c.secrets = make(map[string][32]byte, len(c.Servers))
	for _, server := range c.Servers {
		if _, exists := c.secrets[server.ID]; !identifier.MatchString(server.ID) || exists {
			return errors.New("invalid or duplicate server_id")
		}
		hash, ok := parseHash(server.Hash)
		if !ok || !strings.HasPrefix(server.Hash, "sha256:") {
			return fmt.Errorf("invalid server_secret_hash for %q", server.ID)
		}
		c.secrets[server.ID] = hash
	}
	return c.TURN.validate()
}

func parseHash(value string) (hash [32]byte, ok bool) {
	value = strings.TrimPrefix(value, "sha256:")
	if len(value) != 64 || value != strings.ToLower(value) {
		return hash, false
	}
	_, err := hex.Decode(hash[:], []byte(value))
	return hash, err == nil
}
