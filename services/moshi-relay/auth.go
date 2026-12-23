package main

import (
	"container/list"
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"net/netip"
	"strings"
	"time"
)

func authorized(header string, hash [32]byte) bool {
	token, ok := strings.CutPrefix(header, "Bearer ")
	digest := sha256.Sum256([]byte(token))
	return ok && token != "" && subtle.ConstantTimeCompare(hash[:], digest[:]) == 1
}

func (c *config) isTrusted(addr netip.Addr) bool {
	for _, prefix := range c.trusted {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func (c *config) clientIP(r *http.Request) netip.Addr {
	remote, _ := netip.ParseAddrPort(r.RemoteAddr)
	addr := remote.Addr().WithZone("").Unmap()
	if c.TLS.Mode != "behind-proxy" || !c.isTrusted(addr) {
		return addr
	}
	// Walk through known proxies from the TCP peer towards the client.
	values := r.Header.Values("X-Forwarded-For")
	for i := len(values) - 1; i >= 0; i-- {
		chain := strings.Split(values[i], ",")
		for j := len(chain) - 1; j >= 0; j-- {
			forwarded, err := netip.ParseAddr(strings.TrimSpace(chain[j]))
			if err != nil || forwarded.Zone() != "" {
				return addr
			}
			addr = forwarded.Unmap()
			if !c.isTrusted(addr) {
				return addr
			}
		}
	}
	return addr
}

func clientIPBucket(addr netip.Addr) netip.Addr {
	addr = addr.WithZone("").Unmap()
	if addr.Is6() {
		return netip.PrefixFrom(addr, 64).Masked().Addr()
	}
	return addr
}

const maxRateIPs = 10_000

type ipEntry struct {
	ip    netip.Addr
	start time.Time
	count int
}

// The hub mutex protects the rate limiter.
type ipLimiter struct {
	order list.List
	byIP  map[netip.Addr]*list.Element
}

func (l *ipLimiter) allow(ip netip.Addr, now time.Time, max int) bool {
	ip = clientIPBucket(ip)
	if l.byIP == nil {
		l.byIP = make(map[netip.Addr]*list.Element)
	}
	item := l.byIP[ip]
	if item == nil {
		if len(l.byIP) == maxRateIPs {
			oldest := l.order.Back()
			delete(l.byIP, oldest.Value.(*ipEntry).ip)
			l.order.Remove(oldest)
		}
		item = l.order.PushFront(&ipEntry{ip: ip, start: now})
		l.byIP[ip] = item
	}
	l.order.MoveToFront(item)
	entry := item.Value.(*ipEntry)
	if now.Sub(entry.start) >= time.Minute {
		entry.start, entry.count = now, 0
	}
	if entry.count >= max {
		return false
	}
	entry.count++
	return true
}
