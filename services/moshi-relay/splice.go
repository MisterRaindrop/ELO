package main

import (
	"bytes"
	"errors"
	"io"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

const (
	dataQueueSize = 16
	pendingBytes  = 4096
	budgetWait    = 1500 * time.Millisecond
)

var (
	errBudget    = errors.New("relay byte budget exhausted")
	errOversized = errors.New("relay message exceeds limit")
	errSplice    = errors.New("relay message delivery failed")
)

type memoryBudget struct {
	mu     sync.Mutex
	limit  int64
	used   int64
	notify chan struct{}
}

func (b *memoryBudget) reserve(n int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if n > b.limit-b.used {
		return false
	}
	b.used += n
	return true
}

func (b *memoryBudget) release(n int64) {
	if n == 0 {
		return
	}
	b.mu.Lock()
	b.used -= n
	if b.notify != nil {
		close(b.notify)
		b.notify = nil
	}
	b.mu.Unlock()
}

// waitChannel is called with b.mu held, so a release cannot be missed between
// checking capacity and subscribing.
func (b *memoryBudget) waitChannel() <-chan struct{} {
	if b.notify == nil {
		b.notify = make(chan struct{})
	}
	return b.notify
}

func (b *memoryBudget) reserveWait(n int64, deadline time.Time, done <-chan struct{}) bool {
	if n > b.limit || !canWaitForBudget(deadline, done) {
		return false
	}
	tryReserve := func() (bool, <-chan struct{}) {
		b.mu.Lock()
		defer b.mu.Unlock()
		if n > b.limit-b.used {
			return false, b.waitChannel()
		}
		b.used += n
		return true, nil
	}
	ok, notify := tryReserve()
	return ok || waitForBudget(notify, deadline, done, tryReserve)
}

func canWaitForBudget(deadline time.Time, done <-chan struct{}) bool {
	select {
	case <-done:
		return false
	default:
		return time.Now().Before(deadline)
	}
}

func waitForBudget(notify <-chan struct{}, deadline time.Time, done <-chan struct{},
	tryReserve func() (bool, <-chan struct{}),
) bool {
	if notify == nil {
		return false
	}
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	for notify != nil {
		select {
		case <-done:
			return false
		case <-timer.C:
			return false
		case <-notify:
			if !canWaitForBudget(deadline, done) {
				return false
			}
			var ok bool
			ok, notify = tryReserve()
			if ok {
				return true
			}
		}
	}
	return false
}

type packet struct {
	v1Headroom int64
	budgets    [3]*memoryBudget
	chunks     [][]byte
	size       int64
	charged    int64
	once       sync.Once
}

func (p *packet) tryReserve(n int64) (bool, <-chan struct{}) {
	// Budgets are ordered global, server, pair. Reserve across all layers
	// together so a waiter never holds capacity at a wider layer.
	for _, b := range p.budgets {
		if b != nil && n > b.limit {
			return false, nil
		}
	}
	for i, b := range p.budgets {
		if b == nil {
			continue
		}
		b.mu.Lock()
		defer b.mu.Unlock()
		available := b.limit - b.used
		if i == 0 {
			available -= p.v1Headroom
		}
		if n > available {
			return false, b.waitChannel()
		}
	}
	for _, b := range p.budgets {
		if b != nil {
			b.used += n
		}
	}
	p.charged += n
	return true, nil
}

func (p *packet) release() {
	p.once.Do(func() {
		p.chunks = nil
		for _, b := range p.budgets {
			if b != nil {
				b.release(p.charged)
			}
		}
	})
}

func (p *packet) reader() io.Reader {
	readers := make([]io.Reader, 0, len(p.chunks))
	for _, chunk := range p.chunks {
		readers = append(readers, bytes.NewReader(chunk))
	}
	return io.MultiReader(readers...)
}

type packetReader struct {
	io.Reader
	done       <-chan struct{}
	budgetWait time.Duration
}

func readPacket(reader io.Reader, limit int64, budgets [3]*memoryBudget) (*packet, error) {
	return readPacketWithHeadroom(reader, limit, budgets, 0)
}

func readPacketWithHeadroom(reader io.Reader, limit int64, budgets [3]*memoryBudget, headroom int64) (result *packet, err error) {
	var done <-chan struct{}
	wait := budgetWait
	if source, ok := reader.(packetReader); ok {
		reader, done = source.Reader, source.done
		if source.budgetWait > 0 {
			wait = source.budgetWait
		}
	}
	p := &packet{budgets: budgets, v1Headroom: headroom}
	defer func() {
		if err != nil {
			p.release()
		}
	}()
	var deadline time.Time
	for p.size < limit {
		capacity := min(4096, limit-p.size)
		select {
		case <-done:
			return nil, io.ErrClosedPipe
		default:
		}
		if ok, notify := p.tryReserve(capacity); !ok {
			if deadline.IsZero() {
				deadline = time.Now().Add(wait)
			}
			if !waitForBudget(notify, deadline, done, func() (bool, <-chan struct{}) {
				return p.tryReserve(capacity)
			}) {
				select {
				case <-done:
					return nil, io.ErrClosedPipe
				default:
					return nil, errBudget
				}
			}
		}
		buf := make([]byte, capacity)
		n, err := io.ReadFull(reader, buf)
		if n > 0 {
			p.chunks = append(p.chunks, buf[:n])
			p.size += int64(n)
		}
		switch err {
		case nil:
		case io.EOF, io.ErrUnexpectedEOF:
			return p, nil
		default:
			return nil, err
		}
	}
	// Probe only for EOF. Gorilla independently enforces the full-message limit.
	var extra [1]byte
	if _, err := io.ReadFull(reader, extra[:]); err == io.EOF {
		return p, nil
	} else if err != nil {
		return nil, err
	}
	return nil, errOversized
}

type outgoing struct {
	drained     chan struct{}
	messageType int
	payload     []byte
	data        *packet
}

type closeReason struct {
	code int
	text string
}

var (
	goingAway         = closeReason{websocket.CloseGoingAway, "relay stopping"}
	macGone           = closeReason{websocket.CloseServiceRestart, "Mac disconnected"}
	revoked           = closeReason{4401, "device revoked"}
	macOffline        = closeReason{4404, "Mac offline"}
	allowlistNotReady = closeReason{4503, "allowlist not ready"}
	unclaimed         = closeReason{4504, "Mac did not claim the connection"}
	overload          = closeReason{websocket.CloseInternalServerErr, "relay overloaded"}
	protocol          = closeReason{websocket.CloseProtocolError, "invalid relay message"}
	badSize           = closeReason{websocket.CloseMessageTooBig, "relay message too large"}
	closed            = closeReason{websocket.CloseNormalClosure, "peer disconnected"}
	pairingComplete   = closeReason{websocket.CloseNormalClosure, "pairing complete"}
)

type peerSocket struct {
	wait time.Duration
	*websocket.Conn
	done <-chan struct{}
}

func (ws peerSocket) NextReader() (int, io.Reader, error) {
	kind, reader, err := ws.Conn.NextReader()
	if err != nil {
		return kind, nil, err
	}
	return kind, packetReader{Reader: reader, done: ws.done, budgetWait: ws.wait}, nil
}

type peer struct {
	ws       peerSocket
	queue    chan outgoing
	pongs    chan string
	stop     chan struct{}
	finished chan struct{}
	reason   closeReason
	once     sync.Once
	timeout  time.Duration
}

func controlQueueSize(clientLimit int) int { return max(64, clientLimit+8) }

func newPeer(ws *websocket.Conn, kind string, limit int64, queueSize int) *peer {
	timeout := 5 * time.Second
	if kind == "video" {
		timeout = 1500 * time.Millisecond
	}
	ws.SetReadLimit(limit)
	stop := make(chan struct{})
	p := &peer{ws: peerSocket{Conn: ws, done: stop}, queue: make(chan outgoing, queueSize), pongs: make(chan string, 4),
		stop: stop, finished: make(chan struct{}), timeout: timeout}
	ws.SetCloseHandler(func(int, string) error { return nil })
	ws.SetPingHandler(func(payload string) error {
		select {
		case p.pongs <- payload:
			return nil
		default:
			return errSplice
		}
	})
	return p
}

func writeClose(ws *websocket.Conn, reason closeReason) error {
	return ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(reason.code, reason.text),
		time.Now().Add(250*time.Millisecond))
}

func (p *peer) close(reason closeReason) {
	if p != nil {
		p.once.Do(func() {
			p.reason = reason
			close(p.stop)
			// A v2 writer may be blocked in a 20s network write. Bound
			// revocation and forced shutdown independently of that timeout.
			if p.ws.wait != 0 {
				time.AfterFunc(250*time.Millisecond, func() {
					select {
					case <-p.finished:
					default:
						_ = p.ws.Close()
					}
				})
			}
		})
	}
}

// All application enqueue/close operations are serialized by hub.mu.
func (p *peer) enqueue(item outgoing) bool {
	select {
	case <-p.stop:
		return false
	default:
	}
	select {
	case p.queue <- item:
		return true
	default:
		return false
	}
}

func (p *peer) writeControl(kind int, payload []byte) error {
	return p.ws.WriteControl(kind, payload, time.Now().Add(p.timeout))
}

func (p *peer) write(item outgoing) error {
	if item.drained != nil {
		close(item.drained)
		return nil
	}
	if item.data != nil {
		defer item.data.release()
	}
	if err := p.ws.SetWriteDeadline(time.Now().Add(p.timeout)); err != nil {
		return err
	}
	if item.data == nil {
		return p.ws.WriteMessage(item.messageType, item.payload)
	}
	writer, err := p.ws.NextWriter(websocket.BinaryMessage)
	if err != nil {
		return err
	}
	for _, chunk := range item.data.chunks {
		if _, err := writer.Write(chunk); err != nil {
			return err
		}
	}
	return writer.Close()
}

func (p *peer) runWriter(control bool, interval time.Duration) {
	defer func() {
		_ = p.ws.Close()
		close(p.finished)
	}()
	var ticks <-chan time.Time
	if control {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		ticks = ticker.C
	}
	for {
		select {
		case <-p.stop:
			_ = writeClose(p.ws.Conn, p.reason)
			return
		default:
		}
		select {
		case <-p.stop:
			_ = writeClose(p.ws.Conn, p.reason)
			return
		case <-ticks:
			if p.writeControl(websocket.PingMessage, nil) != nil {
				return
			}
		case pong := <-p.pongs:
			if p.writeControl(websocket.PongMessage, []byte(pong)) != nil {
				return
			}
		case item := <-p.queue:
			select {
			case <-p.stop:
				if item.data != nil {
					item.data.release()
				}
				_ = writeClose(p.ws.Conn, p.reason)
				return
			default:
			}
			if p.write(item) != nil {
				return
			}
		}
	}
}

func (p *peer) wait() {
	<-p.finished
	// The peer has been detached from the hub before draining its queue.
	for {
		select {
		case item := <-p.queue:
			if item.data != nil {
				item.data.release()
			}
		default:
			return
		}
	}
}

func readReason(err error) closeReason {
	switch {
	case errors.Is(err, errOversized), errors.Is(err, websocket.ErrReadLimit):
		return badSize
	case errors.Is(err, errBudget), errors.Is(err, errSplice):
		return overload
	default:
		return closed
	}
}
