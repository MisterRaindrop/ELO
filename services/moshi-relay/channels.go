package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/gorilla/websocket"
)

var (
	identityConflict = closeReason{4409, "identity_conflict"}
	hostGone         = closeReason{1012, "host offline"}
	storageGone      = closeReason{1013, "relay_storage_unavailable"}
)

type presence struct {
	info           hostInfo
	peer           *peer
	gen            uint64
	boot, previous string
	switched       time.Time
	budget         *memoryBudget
}

type subscription struct {
	peer *peer
	seq  uint64
}

type rateWindow struct {
	start time.Time
	count int
}

// Only authenticated identities enter these buckets. Reconnects and dials
// have independent windows so a data burst cannot block the control plane.
func (u *uplink) allowRate(kind string, limit, spaceLimit int, ids ...string) bool {
	now := time.Now()
	if len(u.rates) > 1024 {
		for k, v := range u.rates {
			if now.Sub(v.start) >= time.Minute {
				delete(u.rates, k)
			}
		}
	}
	ids = append(ids, u.store.space)
	for i, id := range ids {
		v := u.rates[kind+id]
		if i == len(ids)-1 {
			limit = spaceLimit
		}
		if now.Sub(v.start) < time.Minute && v.count >= limit {
			return false
		}
	}
	for _, id := range ids {
		key := kind + id
		v := u.rates[key]
		if now.Sub(v.start) >= time.Minute {
			v = rateWindow{start: now}
		}
		v.count++
		u.rates[key] = v
	}
	return true
}

func (u *uplink) webSocket(w http.ResponseWriter, r *http.Request, token string) {
	q := r.URL.Query()
	id, boot := q.Get("hostId"), q.Get("bootInstanceId")
	path := r.URL.Path
	control := path == "/ws/v2/host/control"
	events := path == "/ws/v2/client/events"
	dial := path == "/ws/v2/dial"
	accept := path == "/ws/v2/accept"
	if !control && !events && !dial && !accept {
		http.NotFound(w, r)
		return
	}
	if !events && !identifier.MatchString(id) || control && !identifier.MatchString(boot) {
		fail(w, 400, "invalid_identifier")
		return
	}
	var client string
	var err error
	// A dial or claim is visible to any later DELETE before releasing
	// the gate. Long-lived channels revalidate after the HTTP upgrade.
	u.gate.RLock()
	if control || accept {
		err = u.store.host(r.Context(), id, token)
	} else {
		client, err = u.store.client(r.Context(), token)
		if err == nil && q.Has("clientId") && q.Get("clientId") != client {
			err = errAuth
		}
	}
	var p *tunnel
	var queueSize int
	if err == nil && !websocket.IsWebSocketUpgrade(r) {
		u.gate.RUnlock()
		fail(w, 400, "websocket_required")
		return
	}
	if err == nil {
		u.mu.Lock()
		switch {
		case u.stopping:
			err = errStopping
		case dial:
			p, err = u.dial(r, id, client)
		case accept:
			p, err = u.claim(r, id)
		default:
			subject := client
			queueSize = controlQueueSize(min(u.opts.MaxHosts, 1024))
			if control {
				subject = id
				queueSize = controlQueueSize(min(u.opts.MaxPairsHost, u.opts.MaxPairsSpace, u.cfg.Limits.TCP))
			}
			if !u.allowRate("control:", u.opts.ReconnectRate, u.opts.SpaceControlRate, subject) || !u.hasRoom(control, subject) {
				err = errCapacity
			}
		}
		u.mu.Unlock()
	}
	u.gate.RUnlock()
	if err != nil {
		switch err {
		case errStopping:
			fail(w, 503, "relay_stopping")
		case errOffline:
			fail(w, 503, "host_offline")
		case errParams:
			fail(w, 400, "invalid_parameters")
		default:
			u.reject(w, r, err)
		}
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if p != nil {
		u.attach(p, ws, err, dial)
		return
	}
	if err != nil {
		return
	}
	u.channel(r.Context(), ws, id, boot, client, token, queueSize)
}

// Reserve separate shares for v1, hosts and subscribers. Pending dials
// account for BOTH sockets, including the future accept connection.
func (u *uplink) hasRoom(control bool, id string) bool {
	total := u.cfg.Limits.TCP
	reserve := max(1, total/8)
	hosts, subs := 0, len(u.events)
	for _, host := range u.hosts {
		if host.peer != nil {
			hosts++
		}
	}
	if id != "" {
		if control {
			if old := u.hosts[id]; old == nil || old.peer == nil {
				hosts++
			}
		} else if u.events[id] == nil {
			subs++
		}
	}
	sockets := 2 * len(u.pairs)
	if id == "" {
		sockets += 2
	}
	return sockets+reserve+max(hosts, min(reserve, u.opts.MaxHosts))+max(subs, min(reserve, u.opts.MaxClients)) <= total
}

func (u *uplink) channel(ctx context.Context, ws *websocket.Conn, id, boot, client, token string, size int) {
	isHost := client == ""
	p := newPeer(ws, "control", maxMessage, size)
	// Serialize the snapshot/activation with DB membership changes. A
	// disconnect can race this query, so merge presence under hub.mu.
	u.gate.Lock()
	var hosts []hostInfo
	var host hostInfo
	var err error
	if isHost {
		host, err = u.store.activate(ctx, id, token)
	} else {
		if _, err = u.store.client(ctx, token); err == nil {
			hosts, err = listHosts(ctx, u.store.db, 0, true, true)
		}
	}
	u.mu.Lock()
	switch {
	case u.stopping:
		p.close(goingAway)
	case errors.Is(err, errAuth):
		p.close(revoked)
	case err != nil:
		p.close(storageGone)
	case isHost:
		if !u.hasRoom(true, id) {
			p.close(overload)
		} else {
			u.online(p, host, boot)
		}
	case !u.hasRoom(false, client):
		p.close(overload)
	default:
		if old := u.events[client]; old != nil {
			old.peer.close(goingAway)
		}
		u.annotate(hosts)
		u.seq++
		u.events[client] = &subscription{peer: p, seq: u.seq}
		controlMessage(p, map[string]any{"type": "hosts_snapshot", "snapshotSeq": u.seq, "hosts": hosts})
	}
	u.mu.Unlock()
	u.gate.Unlock()

	go p.runWriter(true, u.pingInterval)
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(u.controlDeadline)) })
	_ = ws.SetReadDeadline(time.Now().Add(u.controlDeadline))
	// Both channels are server-push only. NextReader processes ping/pong
	// until a close, deadline or unexpected application message.
	_, _, err = ws.NextReader()
	u.mu.Lock()
	if err == nil {
		p.close(protocol)
	} else {
		p.close(readReason(err))
	}
	if isHost {
		if state := u.hosts[id]; state != nil && state.peer == p {
			state.peer = nil
			state.info.Online = false
			u.cancelPending(id)
			u.publish("host_offline", state.info)
		}
	} else if sub := u.events[client]; sub != nil && sub.peer == p {
		delete(u.events, client)
	}
	u.mu.Unlock()
	p.wait()
}

func (u *uplink) online(p *peer, host hostInfo, boot string) {
	state := u.hosts[host.ID]
	if state == nil {
		state = &presence{budget: &memoryBudget{limit: u.cfg.Limits.ServerBytes}}
		u.hosts[host.ID] = state
	}
	if state.info.Conflict {
		p.close(identityConflict)
		return
	}
	// A clean A -> B restart is fine. Overlapping boots or a rapid
	// A -> B -> A takeover signal competing copies of the same key.
	if state.boot != "" && state.boot != boot {
		if state.peer != nil || (state.previous == boot && time.Since(state.switched) < u.controlDeadline) {
			state.info.Conflict = true
			state.info.Online = false
			state.info.Status = "identity_conflict"
			state.peer.close(identityConflict)
			state.peer = nil
			p.close(identityConflict)
			for _, pair := range u.pairs {
				if pair.hostID == host.ID {
					u.drop(pair, identityConflict)
				}
			}
			u.publish("host_conflict", state.info)
			return
		}
		state.previous, state.switched = state.boot, time.Now()
	}
	state.peer.close(hostGone)
	u.cancelPending(host.ID)
	u.gen++
	host.Online = true
	state.peer, state.boot, state.gen, state.info = p, boot, u.gen, host
	controlMessage(p, map[string]any{"type": "hello_ack", "controlGen": state.gen})
	u.publish("host_online", host)
}

func (u *uplink) annotate(hosts []hostInfo) {
	for i, h := range hosts {
		hosts[i] = u.withPresence(h)
	}
}

// Caller holds hub.mu.
func (u *uplink) withPresence(h hostInfo) hostInfo {
	if state := u.hosts[h.ID]; state != nil {
		return state.info
	}
	return h
}

func (u *uplink) publish(kind string, host hostInfo) {
	u.seq++
	for _, sub := range u.events {
		// Per-stream sequence numbers stay contiguous when other clients
		// request a fresh snapshot.
		sub.seq++
		if !controlMessage(sub.peer, map[string]any{"type": kind, "snapshotSeq": sub.seq, "hostId": host.ID, "host": host}) {
			sub.peer.close(overload)
		}
	}
}

// Called with the membership gate held after the roster commit. This
// notification is independent of the hosts_snapshot sequence.
func (u *uplink) publishRoster(version, epoch uint64) {
	payload, _ := json.Marshal(map[string]any{"type": "roster_updated", "version": version, "root_epoch": epoch})
	message := outgoing{messageType: websocket.TextMessage, payload: payload}
	u.mu.Lock()
	defer u.mu.Unlock()
	for _, host := range u.hosts {
		if host.peer != nil && !host.peer.enqueue(message) {
			host.peer.close(overload)
		}
	}
	for _, sub := range u.events {
		if !sub.peer.enqueue(message) {
			sub.peer.close(overload)
		}
	}
}

func (u *uplink) cancelPending(id string) {
	for _, p := range u.pairs {
		if p.hostID == id && !p.active {
			u.drop(p, hostGone)
		}
	}
}

func (u *uplink) kick(kind, id string) {
	if kind == "hosts" {
		if state := u.hosts[id]; state != nil {
			state.peer.close(revoked)
		}
		delete(u.hosts, id)
		delete(u.pushNext, id)
		u.publish("host_revoked", hostInfo{ID: id, Status: "revoked"})
	} else if sub := u.events[id]; sub != nil {
		sub.peer.close(revoked)
		delete(u.events, id)
	}
	for _, p := range u.pairs {
		if kind == "hosts" && p.hostID == id || kind == "clients" && p.clientID == id {
			u.drop(p, revoked)
		}
	}
}
