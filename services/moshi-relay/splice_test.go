package main

import (
	"bytes"
	"io"
	"testing"
	"time"
)

func TestReadPacketWaitsForWriterToDrainBurst(t *testing.T) {
	for index, name := range []string{"global", "server", "pair"} {
		t.Run(name, func(t *testing.T) {
			budgets := [3]*memoryBudget{{limit: 1 << 20}, {limit: 1 << 20}, {limit: 1 << 20}}
			full := budgets[index]
			full.limit = 4096
			payload := bytes.Repeat([]byte("x"), 4096)
			inFlight, err := readPacket(bytes.NewReader(payload), 4096, budgets)
			if err != nil {
				t.Fatal(err)
			}
			defer inFlight.release()

			type result struct {
				packet *packet
				err    error
			}
			finished := make(chan result, 1)
			go func() {
				p, err := readPacket(bytes.NewReader(payload), 4096, budgets)
				finished <- result{p, err}
			}()
			waitFor(t, time.Second, func() bool {
				full.mu.Lock()
				defer full.mu.Unlock()
				return full.notify != nil
			})
			select {
			case got := <-finished:
				t.Fatalf("packet finished before the writer drained: %v", got.err)
			default:
			}
			for _, budget := range budgets {
				budget.mu.Lock()
				used := budget.used
				budget.mu.Unlock()
				if used != 4096 {
					t.Fatalf("waiter held budget bytes: %d", used)
				}
			}
			inFlight.release()
			select {
			case got := <-finished:
				if got.err != nil {
					t.Fatal(got.err)
				}
				defer got.packet.release()
				body, err := io.ReadAll(got.packet.reader())
				if err != nil || !bytes.Equal(body, payload) {
					t.Fatalf("resumed read returned %d bytes, err = %v", len(body), err)
				}
			case <-time.After(time.Second):
				t.Fatal("packet did not resume when the writer drained")
			}
		})
	}
}

func TestReadPacketTimesOutAndReleasesPartialReservation(t *testing.T) {
	budget := &memoryBudget{limit: 8192}
	if !budget.reserve(4096) {
		t.Fatal("could not simulate in-flight writer")
	}
	defer budget.release(4096)
	const timeout = 30 * time.Millisecond
	reader := packetReader{Reader: bytes.NewReader(make([]byte, 8192)), budgetWait: timeout}
	start := time.Now()
	if p, err := readPacket(reader, 8192, [3]*memoryBudget{budget}); p != nil || err != errBudget {
		t.Fatalf("expected errBudget from stalled writer, got packet %v and error %v", p, err)
	}
	if elapsed := time.Since(start); elapsed < timeout || elapsed > time.Second {
		t.Fatalf("stall lasted %s, expected at least %s and less than 1s", elapsed, timeout)
	}
	if budget.used != 4096 {
		t.Fatalf("partial packet leaked reservations: %d bytes used", budget.used)
	}
}

func TestDuplexMuxFramesFitSmallPairBudget(t *testing.T) {
	const frame = (32 << 10) + 9 + 17
	for _, tc := range []struct {
		name  string
		limit int64
		split int
	}{
		{"68KiB", 68 << 10, 32 << 10},
		{"minimum", maxMessage, 24 << 10},
	} {
		t.Run(tc.name, func(t *testing.T) {
			budgets := [3]*memoryBudget{{limit: 1 << 20}, {limit: 1 << 20}, {limit: tc.limit}}
			payload := bytes.Repeat([]byte("x"), frame)
			var writers [2]*io.PipeWriter
			done := make(chan error, 2)
			for i := range writers {
				r, w := io.Pipe()
				writers[i] = w
				t.Cleanup(func() { w.Close() })
				go func() {
					defer r.Close()
					// Exercise the pool boundaries independently of admission.
					p, err := assemblePacket(r, maxMessage, budgets, 0, nil, budgetWait)
					if err == nil {
						body, readErr := io.ReadAll(p.reader())
						if readErr != nil || !bytes.Equal(body, payload) {
							t.Error("corrupt frame")
						}
						p.release()
					}
					done <- err
				}()
				// Neither direction can finish the frame before both reach split.
				_, err := w.Write(payload[:tc.split])
				check(t, err)
			}
			for _, w := range writers {
				go func() {
					defer w.Close()
					if _, err := w.Write(payload[tc.split:]); err != nil {
						t.Error(err)
					}
				}()
			}
			for range writers {
				check(t, <-done)
			}
			for _, budget := range budgets {
				if budget.used != 0 {
					t.Fatal("leaked duplex budget")
				}
			}
		})
	}
}

func TestSmallPairAllowsDuplexMaximumFramesAndCancelsWaiters(t *testing.T) {
	for _, size := range []int{(32 << 10) + 26, (33 << 10) + 1, maxMessage} {
		for _, limit := range []int64{maxMessage, 68 << 10} {
			budgets := [3]*memoryBudget{{limit: 1 << 20}, {limit: 1 << 20}, {limit: limit}}
			payload := bytes.Repeat([]byte("x"), size)
			finished := make(chan error, 2)
			read := func(r io.Reader) {
				p, err := readPacket(r, maxMessage, budgets)
				if err == nil {
					got, readErr := io.ReadAll(p.reader())
					if readErr != nil || !bytes.Equal(got, payload) {
						t.Error("corrupt frame")
					}
					p.release()
				}
				finished <- err
			}
			r, w := io.Pipe()
			go read(r)
			// Hold the first frame mid-assembly, then start the reverse one.
			_, err := w.Write(payload[:24<<10])
			check(t, err)
			done := make(chan struct{})
			close(done)
			_, err = readPacket(packetReader{Reader: bytes.NewReader(payload), done: done}, maxMessage, budgets)
			if err != io.ErrClosedPipe {
				t.Fatalf("cancelled assembly: %v", err)
			}
			go read(bytes.NewReader(payload))
			_, err = w.Write(payload[24<<10:])
			check(t, err)
			check(t, w.Close())
			for range 2 {
				check(t, <-finished)
			}
			check(t, r.Close())
			for _, b := range budgets {
				if b.used != 0 {
					t.Fatalf("size %d, limit %d: leaked %d", size, limit, b.used)
				}
			}
		}
	}
}

func TestReadPacketCancellationReleasesPartialReservation(t *testing.T) {
	budgets := [3]*memoryBudget{{limit: 1 << 20}, {limit: 1 << 20}, {limit: 4096}}
	done := make(chan struct{})
	reader := packetReader{Reader: bytes.NewReader(make([]byte, 8192)), done: done}
	finished := make(chan error, 1)
	go func() {
		p, err := readPacket(reader, 8192, budgets)
		if p != nil {
			p.release()
		}
		finished <- err
	}()
	waitFor(t, time.Second, func() bool {
		pair := budgets[2]
		pair.mu.Lock()
		defer pair.mu.Unlock()
		return pair.notify != nil
	})
	close(done)
	select {
	case err := <-finished:
		if err != io.ErrClosedPipe {
			t.Fatalf("canceled packet returned %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("canceled packet did not return")
	}
	for _, budget := range budgets {
		if budget.used != 0 {
			t.Fatalf("canceled packet left %d bytes reserved", budget.used)
		}
	}
}

func TestReserveWaitWakesAllWaitersAndHonorsCancellation(t *testing.T) {
	budget := &memoryBudget{limit: 2}
	if !budget.reserve(2) {
		t.Fatal("could not fill the budget")
	}
	done := make(chan struct{})
	canceled := make(chan bool, 1)
	go func() { canceled <- budget.reserveWait(2, time.Now().Add(time.Second), done) }()
	waitFor(t, time.Second, func() bool {
		budget.mu.Lock()
		defer budget.mu.Unlock()
		return budget.notify != nil
	})
	close(done)
	if <-canceled {
		t.Fatal("canceled waiter reserved bytes")
	}

	reserved := make(chan bool, 2)
	for range 2 {
		go func() { reserved <- budget.reserveWait(1, time.Now().Add(time.Second), nil) }()
	}
	budget.release(2)
	for range 2 {
		if !<-reserved {
			t.Fatal("waiter missed released capacity")
		}
	}
	budget.release(2)
}

func TestPooledPacketBoundaries(t *testing.T) {
	for _, size := range []int{0, 1, 255, 256, 257, 1024, 4096, 4097, 8192, 32768, 65535} {
		payload := bytes.Repeat([]byte{byte(size + 3)}, size)
		budget := &memoryBudget{limit: maxMessage}
		p, err := readPacket(bytes.NewReader(payload), maxMessage, [3]*memoryBudget{budget})
		check(t, err)
		got, err := io.ReadAll(p.reader())
		check(t, err)
		var allocated int64
		for _, chunk := range p.chunks {
			allocated += int64(cap(*chunk))
		}
		if !bytes.Equal(got, payload) || budget.used != allocated || (size == 4096 && allocated != 4096) {
			t.Fatalf("size=%d allocated=%d used=%d", size, allocated, budget.used)
		}
		p.release()
		p.release()
		if budget.used != 0 {
			t.Fatal("leaked budget")
		}
	}
}
