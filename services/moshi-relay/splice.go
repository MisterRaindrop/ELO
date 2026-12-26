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
	mu       sync.Mutex
	limit    int64
	used     int64
	notify   chan struct{}
	assembly chan struct{}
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

// Include the Mux header and Noise envelope in the block ending near 32 KiB.
// Two directions must not each pin 32 KiB and then wait for another 8 KiB.
// Even at the minimum pair budget (65535) one direction can reach 33 KiB
// while the other holds 24 KiB. Keep the next boundary at 40 KiB.
var chunkSizes = [...]int64{256, 768, 3072, 4096, 8192, 8192, 9 << 10, 7 << 10, 8192, 8192, 8191}
var chunkPools [len(chunkSizes)]sync.Pool

func acquireChunk(index int, capacity int64) *[]byte {
	if capacity == chunkSizes[index] {
		if b := chunkPools[index].Get(); b != nil {
			return b.(*[]byte)
		}
	}
	b := make([]byte, capacity)
	return &b
}

type packet struct {
	v1Headroom int64
	budgets    [3]*memoryBudget
	chunks     []*[]byte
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
		for i, chunk := range p.chunks {
			if int64(cap(*chunk)) == chunkSizes[i] {
				*chunk = (*chunk)[:cap(*chunk)]
				chunkPools[i].Put(chunk)
			}
		}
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
		readers = append(readers, bytes.NewReader(*chunk))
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
	if limit > maxMessage {
		return nil, errOversized
	}
	var done <-chan struct{}
	wait := budgetWait
	if source, ok := reader.(packetReader); ok {
		reader, done = source.Reader, source.done
		if source.budgetWait > 0 {
			wait = source.budgetWait
		}
	}
	// NextReader has already received a message header. If two maximum
	// messages cannot fit, admit only one partial message at a time. Neither
	// direction holds even its first chunk while waiting for the other.
	// Release admission on assembly, before enqueue or socket I/O by the writer.
	if pair := budgets[2]; pair != nil && pair.limit < limit+maxMessage {
		pair.mu.Lock()
		if pair.assembly == nil {
			pair.assembly = make(chan struct{}, 1)
		}
		turn := pair.assembly
		pair.mu.Unlock()
		select {
		case turn <- struct{}{}:
			defer func() { <-turn }()
		case <-done:
			return nil, io.ErrClosedPipe
		case <-time.After(wait):
			return nil, errBudget
		}
	}
	return assemblePacket(reader, limit, budgets, headroom, done, wait)
}

func assemblePacket(reader io.Reader, limit int64, budgets [3]*memoryBudget, headroom int64, done <-chan struct{}, wait time.Duration) (result *packet, err error) {
	p := &packet{budgets: budgets, v1Headroom: headroom}
	defer func() {
		if err != nil {
			p.release()
		}
	}()
	var deadline time.Time
	var probe [1]byte
	for p.size < limit {
		index := len(p.chunks)
		capacity := min(chunkSizes[index], limit-p.size)
		select {
		case <-done:
			return nil, io.ErrClosedPipe
		default:
		}
		// Check EOF without waiting for more credit at an exact block boundary.
		if index > 0 {
			if _, err := io.ReadFull(reader, probe[:]); err == io.EOF {
				return p, nil
			} else if err != nil {
				return nil, err
			}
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
		chunk := acquireChunk(index, capacity)
		start := 0
		if index > 0 {
			(*chunk)[0] = probe[0]
			start = 1
		}
		n, err := io.ReadFull(reader, (*chunk)[start:])
		*chunk = (*chunk)[:start+n]
		p.chunks = append(p.chunks, chunk)
		p.size += int64(start + n)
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
	wait     time.Duration
	assembly time.Duration
	*websocket.Conn
	done <-chan struct{}
}

func (ws peerSocket) NextReader() (int, io.Reader, error) {
	// Idle data sockets have no application deadline. Once a message starts,
	// bound the time a partial payload can pin its buffers and reservations.
	if ws.assembly != 0 {
		if err := ws.SetReadDeadline(time.Time{}); err != nil {
			return 0, nil, err
		}
	}
	kind, reader, err := ws.Conn.NextReader()
	if err != nil {
		return kind, nil, err
	}
	if ws.assembly != 0 {
		if err := ws.SetReadDeadline(time.Now().Add(ws.assembly + ws.wait)); err != nil {
			return 0, nil, err
		}
	}
	return kind, packetReader{Reader: reader, done: ws.done, budgetWait: ws.wait}, nil
}

type peer struct {
	lifecycle sync.Mutex
	ws        peerSocket
	queue     chan outgoing
	dataSlots chan struct{}
	pongs     chan string
	stop      chan struct{}
	finished  chan struct{}
	reason    closeReason
	once      sync.Once
	timeout   time.Duration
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
	if kind == "uplink" {
		p.dataSlots = make(chan struct{}, queueSize-1)
	}
	if kind != "control" {
		p.ws.assembly = 15 * time.Second
	}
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
			p.lifecycle.Lock()
			defer p.lifecycle.Unlock()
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

// Serialize enqueue with shutdown so no packet arrives after the final drain.
func (p *peer) enqueue(item outgoing) bool {
	p.lifecycle.Lock()
	defer p.lifecycle.Unlock()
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

// Small packets may fill the queue well before the byte budget. Backpressure
// the single tunnel reader outside hub.mu and leave a slot for the FIN barrier.
func (p *peer) enqueueData(body *packet) bool {
	select {
	case p.dataSlots <- struct{}{}:
	default:
		timer := time.NewTimer(p.ws.wait)
		defer timer.Stop()
		select {
		case p.dataSlots <- struct{}{}:
		case <-p.stop:
			return false
		case <-timer.C:
			return false
		}
	}
	if p.enqueue(outgoing{data: body}) {
		return true
	}
	<-p.dataSlots
	return false
}

func (p *peer) dequeued(item outgoing) {
	if p.dataSlots != nil && item.data != nil {
		<-p.dataSlots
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
		if _, err := writer.Write(*chunk); err != nil {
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
			p.dequeued(item)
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
			p.dequeued(item)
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
