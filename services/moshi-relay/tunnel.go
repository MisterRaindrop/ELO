package main

import (
	"errors"
	"log"
	"net/http"
	"net/netip"
	"strconv"
	"time"

	"github.com/gorilla/websocket"
)

var (
	errStopping = errors.New("relay stopping")
	errOffline  = errors.New("host offline")
	errParams   = errors.New("invalid parameters")
	dialExpired = closeReason{4504, "host did not claim the connection"}
)

type tunnel struct {
	id, hostID, clientID        string
	expires                     time.Time
	gen                         uint64
	clientIP, hostIP            netip.Addr
	client, host                *peer
	budgets                     [3]*memoryBudget
	ready                       chan struct{}
	timer                       *time.Timer
	claimed, active, halfClosed bool
	drained                     int
	closing                     *closeReason
}

func dataSlots(bytes int64) int { return max(64, int(bytes/4096)+1) }

// Keep space below the direct TCP hard limit for new control/v1 sockets
// even if all data connections share a NAT. Trusted proxies have no IP cap.
func (u *uplink) dataIP(r *http.Request) (netip.Addr, bool) {
	addr, _ := netip.ParseAddrPort(r.RemoteAddr)
	ip := addr.Addr().WithZone("").Unmap()
	if !ip.IsValid() || u.cfg.TLS.Mode == "behind-proxy" && u.cfg.isTrusted(ip) {
		return netip.Addr{}, true
	}
	ip = clientIPBucket(ip)
	count := 0
	for _, p := range u.pairs {
		if p.clientIP == ip {
			count++
		}
		if p.hostIP == ip {
			count++
		}
	}
	limit := u.cfg.Limits.TCPPerIP
	return ip, count < limit-limit/4
}

func dialTimeout(r *http.Request) (time.Duration, error) {
	q := r.URL.Query()
	timeout := 15 * time.Second
	for key, unit := range map[string]time.Duration{"timeoutSec": time.Second, "deadlineMs": time.Millisecond} {
		if q.Has(key) {
			n, err := strconv.ParseUint(q.Get(key), 10, 32)
			if err != nil || n == 0 {
				return 0, errParams
			}
			timeout = min(timeout, time.Duration(n)*unit)
		}
	}
	return timeout, nil
}

// dial, claim, drop and all enqueue operations run with hub.mu held.
func (u *uplink) dial(r *http.Request, id, client string) (*tunnel, error) {
	timeout, err := dialTimeout(r)
	if err != nil {
		return nil, err
	}
	state := u.hosts[id]
	if state != nil && state.info.Conflict {
		return nil, errConflict
	}
	if state == nil || state.peer == nil {
		return nil, errOffline
	}
	if !u.allowRate("dial:", u.opts.DialRate, u.opts.SpaceDialRate, client, id) {
		return nil, errCapacity
	}
	ip, ok := u.dataIP(r)
	if !ok || !u.hasRoom(false, "") || len(u.pairs) >= u.opts.MaxPairsSpace {
		return nil, errCapacity
	}
	hosts, clients := 0, 0
	for _, p := range u.pairs {
		if p.hostID == id {
			hosts++
		}
		if p.clientID == client {
			clients++
		}
	}
	if hosts >= u.opts.MaxPairsHost || clients >= u.opts.MaxPairsClient {
		return nil, errCapacity
	}
	p := &tunnel{id: randomHex(16), hostID: id, clientID: client, gen: state.gen, expires: time.Now().Add(timeout), clientIP: ip, ready: make(chan struct{}),
		budgets: [3]*memoryBudget{&u.global, state.budget, {limit: u.cfg.Limits.PairBytes}}}
	if !controlMessage(state.peer, map[string]any{"type": "dial_request", "controlGen": p.gen, "clientId": client,
		"connectionId": p.id}) {
		return nil, errCapacity
	}
	u.pairs[p.id] = p
	p.timer = time.AfterFunc(timeout, func() {
		var dropped bool
		var hostID, connID string
		var gen uint64
		var claimed bool
		u.mu.Lock()
		if !p.active {
			hostID, connID, gen, claimed = p.hostID, shortID(p.id), p.gen, p.claimed
			dropped = u.drop(p, dialExpired)
		}
		u.mu.Unlock()
		if dropped {
			log.Printf("uplink tunnel timed out (4504): host=%s conn=%s gen=%d claimed=%t",
				hostID, connID, gen, claimed)
		}
	})
	return p, nil
}

func (u *uplink) claim(r *http.Request, id string) (*tunnel, error) {
	q := r.URL.Query()
	cid, raw := q.Get("connectionId"), q.Get("controlGen")
	gen, err := strconv.ParseUint(raw, 10, 64)
	if err != nil || !identifier.MatchString(cid) {
		return nil, errParams
	}
	p, state := u.pairs[cid], u.hosts[id]
	if p == nil || !time.Now().Before(p.expires) || p.claimed || p.hostID != id || state == nil || state.peer == nil || state.gen != gen || p.gen != gen {
		return nil, errMissing
	}
	ip, ok := u.dataIP(r)
	if !ok {
		return nil, errCapacity
	}
	p.hostIP, p.claimed = ip, true
	return p, nil
}

func (u *uplink) drop(p *tunnel, reason closeReason) bool {
	if p.closing != nil {
		return false
	}
	p.closing = &reason
	delete(u.pairs, p.id)
	p.timer.Stop()
	p.client.close(reason)
	p.host.close(reason)
	return true
}

func (u *uplink) attach(p *tunnel, ws *websocket.Conn, err error, client bool) {
	if err != nil {
		u.mu.Lock()
		u.drop(p, closed)
		u.mu.Unlock()
		return
	}
	src := newPeer(ws, "uplink", maxMessage, dataSlots(p.budgets[2].limit))
	src.timeout = time.Duration(u.opts.PairWriteSec) * time.Second
	src.ws.wait = time.Duration(u.opts.PairWaitSec) * time.Second
	var expiredDropped bool
	var hostID, connID string
	var gen uint64
	var claimed bool
	u.mu.Lock()
	if client {
		p.client = src
	} else {
		p.host = src
	}
	if p.closing != nil {
		src.close(*p.closing)
	} else if !time.Now().Before(p.expires) {
		hostID, connID, gen, claimed = p.hostID, shortID(p.id), p.gen, p.claimed
		expiredDropped = u.drop(p, dialExpired)
	} else if p.client != nil && p.host != nil {
		p.active = true
		p.timer.Stop()
		close(p.ready)
	}
	u.mu.Unlock()
	go src.runWriter(false, 0)
	if expiredDropped {
		log.Printf("uplink tunnel timed out (4504): host=%s conn=%s gen=%d claimed=%t",
			hostID, connID, gen, claimed)
	}
	// Leave early data in the transport until both sides are attached.
	// Closing ready publishes the two immutable peer pointers to readers.
	select {
	case <-p.ready:
		dst := p.host
		if !client {
			dst = p.client
		}
		u.forward(p, src, dst)
	case <-src.stop:
	}
	<-src.stop
	src.wait()
}

func (u *uplink) forward(p *tunnel, src, dst *peer) {
	// Leave a share of the global budget for v1 control and data, but
	// keep one full pair usable even on small installations.
	total := p.budgets[0].limit
	headroom := min(total/8, total-p.budgets[2].limit)
	for {
		kind, reader, err := src.ws.NextReader()
		if err != nil {
			if readReason(err) == closed {
				u.halfClose(p, src, dst)
				return
			}
			u.mu.Lock()
			u.drop(p, readReason(err))
			u.mu.Unlock()
			return
		}
		if kind != websocket.BinaryMessage {
			u.mu.Lock()
			u.drop(p, protocol)
			u.mu.Unlock()
			return
		}
		// Blocking budget waits are always outside hub.mu. From the
		// enqueue until writer completion the queue owns the full charge.
		body, err := readPacketWithHeadroom(reader, maxMessage, p.budgets, headroom)
		u.mu.Lock()
		if err != nil {
			u.drop(p, readReason(err))
			u.mu.Unlock()
			return
		}
		if !dst.enqueue(outgoing{data: body}) {
			body.release()
			u.drop(p, overload)
			u.mu.Unlock()
			return
		}
		u.mu.Unlock()
	}
}

// Fin is inside Noise and stays opaque. On transport EOF put a barrier
// behind the last complete message, without closing the reverse direction.
// Both writers must cross their barriers before normal teardown.
func (u *uplink) halfClose(p *tunnel, src, dst *peer) {
	barrier := make(chan struct{})
	u.mu.Lock()
	if p.closing != nil {
		u.mu.Unlock()
		return
	}
	if !p.halfClosed {
		p.halfClosed = true
		p.timer = time.AfterFunc(5*time.Second, func() {
			u.mu.Lock()
			u.drop(p, closed)
			u.mu.Unlock()
		})
	}
	if !dst.enqueue(outgoing{drained: barrier}) {
		u.drop(p, overload)
	}
	u.mu.Unlock()
	select {
	case <-src.stop:
	case <-barrier:
		u.mu.Lock()
		p.drained++
		if p.drained == 2 {
			u.drop(p, closed)
		}
		u.mu.Unlock()
	}
}
