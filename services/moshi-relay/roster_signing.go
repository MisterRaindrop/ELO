package main

import (
	"crypto/ed25519"
	"encoding/binary"
	"slices"
	"strings"
	"unicode"
	"unicode/utf16"
)

// The v1 signed fields in src/shared/uplink/roster.ts. Keep the original
// JSON separately so that new fields survive storage and retransmission.
type deviceRoster struct {
	V        uint32         `json:"v"`
	Space    string         `json:"space_id"`
	Epoch    uint64         `json:"root_epoch"`
	Version  uint64         `json:"version"`
	IssuedAt string         `json:"issued_at"`
	Devices  []rosterDevice `json:"devices"`
	Hosts    []rosterHost   `json:"hosts"`
}

type rosterDevice struct {
	ClientID string   `json:"client_id"`
	GrantID  string   `json:"grant_id"`
	Name     string   `json:"name"`
	Type     string   `json:"device_type"`
	Public   string   `json:"client_pub"`
	SSH      string   `json:"ssh_pub,omitempty"`
	Targets  []string `json:"allowed_targets"`
	Scope    string   `json:"mobile_scope"`
	Hosts    []string `json:"host_scope,omitempty"`
}

type rosterHost struct {
	ID       string   `json:"host_id"`
	Public   string   `json:"noise_pub_key"`
	User     string   `json:"ssh_user"`
	Port     uint16   `json:"ssh_loopback_port"`
	Keys     []string `json:"ssh_host_keys"`
	Revision uint64   `json:"host_key_revision"`
	AlwaysOn *bool    `json:"always_on,omitempty"`
	Hostname string   `json:"hostname,omitempty"`
}

// JS compares strings by UTF-16 code units, but encodes lengths in UTF-8
// bytes. String.trim also includes the BOM and excludes U+0085.
func compareJS(a, b string) int {
	// UTF-8 sort order only differs for supplementary characters.
	if !strings.ContainsFunc(a, supplementary) && !strings.ContainsFunc(b, supplementary) {
		return strings.Compare(a, b)
	}
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

func supplementary(r rune) bool { return r > 0xffff }

func trimJS(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return r == '\ufeff' || r != '\u0085' && unicode.IsSpace(r)
	})
}

type signingInput []byte

func (b *signingInput) lp(s string) {
	*b = binary.BigEndian.AppendUint32(*b, uint32(len(s)))
	*b = append(*b, s...)
}

func (b *signingInput) u64(n uint64) {
	*b = binary.BigEndian.AppendUint64(*b, n)
}

func (b *signingInput) set(values []string) {
	slices.SortFunc(values, compareJS)
	values = slices.Compact(values)
	*b = binary.BigEndian.AppendUint32(*b, uint32(len(values)))
	for _, value := range values {
		b.lp(value)
	}
}

func (r deviceRoster) signingInput() []byte {
	const maxSafeInteger = 1<<53 - 1
	if r.Epoch > maxSafeInteger || r.Version > maxSafeInteger || r.Devices == nil || r.Hosts == nil {
		return nil
	}
	b := signingInput("elo-uplink-roster/v1\x00")
	b = binary.BigEndian.AppendUint32(b, r.V)
	b.lp(r.Space)
	b.u64(r.Epoch)
	b.u64(r.Version)
	b.lp(r.IssuedAt)

	r.Devices = slices.Clone(r.Devices)
	slices.SortStableFunc(r.Devices, func(a, b rosterDevice) int {
		if c := compareJS(a.ClientID, b.ClientID); c != 0 {
			return c
		}
		return compareJS(a.GrantID, b.GrantID)
	})
	b = binary.BigEndian.AppendUint32(b, uint32(len(r.Devices)))
	for _, d := range r.Devices {
		if d.Targets == nil {
			return nil
		}
		b.lp(d.ClientID)
		b.lp(d.GrantID)
		b.lp(d.Name)
		b.lp(d.Type)
		b.lp(d.Public)
		b.lp(trimJS(d.SSH))
		b.set(slices.Clone(d.Targets))
		b.lp(d.Scope)
		b.set(slices.Clone(d.Hosts))
	}

	r.Hosts = slices.Clone(r.Hosts)
	slices.SortStableFunc(r.Hosts, func(a, b rosterHost) int { return compareJS(a.ID, b.ID) })
	b = binary.BigEndian.AppendUint32(b, uint32(len(r.Hosts)))
	for _, h := range r.Hosts {
		if h.Keys == nil || h.Revision > maxSafeInteger {
			return nil
		}
		b.lp(h.ID)
		b.lp(h.Public)
		b.lp(h.User)
		b = binary.BigEndian.AppendUint16(b, h.Port)
		keys := make([]string, 0, len(h.Keys))
		for _, key := range h.Keys {
			if k := trimJS(key); k != "" {
				keys = append(keys, k)
			}
		}
		b.set(keys)
		b.u64(h.Revision)
		if h.AlwaysOn != nil && !*h.AlwaysOn {
			b = append(b, 0)
		} else {
			b = append(b, 1)
		}
		b.lp(trimJS(h.Hostname))
	}
	return b
}

func recoverOwnerInput(space string, epoch uint64, client, public, nonce string) []byte {
	b := signingInput("elo-uplink-recover-owner/v1\x00")
	b.lp(space)
	b.u64(epoch)
	b.lp(client)
	b.lp(public)
	b.lp(nonce)
	return b
}

func verifyOwner(public, signature string, input []byte) bool {
	key, ok := decodeCanonicalBase64(public, ed25519.PublicKeySize)
	sig, valid := decodeCanonicalBase64(signature, ed25519.SignatureSize)
	return ok && valid && input != nil && ed25519.Verify(key, input, sig)
}
