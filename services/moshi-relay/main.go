package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		log.Print(err)
		os.Exit(1)
	}
}

func run(args []string) error {
	if len(args) > 0 && (args[0] == "space" || args[0] == "backup" || args[0] == "init-space") {
		return admin(args, os.Stdout)
	}
	regen := len(args) > 0 && args[0] == "regen-cert"
	if regen {
		args = args[1:]
	}
	flags := flag.NewFlagSet("moshi-relay", flag.ContinueOnError)
	path := flags.String("config", "moshi-relay.yaml", "YAML configuration file")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("usage: moshi-relay [regen-cert] [-config path]")
	}
	cfg, err := loadConfig(*path)
	if err != nil {
		return err
	}
	if regen {
		if cfg.TLS.Mode != "self-signed" {
			return errors.New("regen-cert requires self-signed mode")
		}
		_, fingerprint, err := relayTLS(cfg, true)
		if err == nil {
			fmt.Println(fingerprint)
		}
		return err
	}

	signals := make(chan os.Signal, 4)
	signal.Notify(signals, syscall.SIGHUP, syscall.SIGTERM, os.Interrupt)
	defer signal.Stop(signals)
	listener, err := listen(cfg)
	if err != nil {
		return err
	}
	h := newHub(cfg)
	if tls, ok := listener.(*handshakeListener); ok {
		h.tcp = tls.Listener.(*limitListener)
	} else {
		h.tcp = listener.(*limitListener)
	}
	server := &http.Server{Handler: h, ReadHeaderTimeout: time.Duration(cfg.Limits.HeaderSec) * time.Second,
		WriteTimeout: 10 * time.Second, MaxHeaderBytes: cfg.Limits.HeaderBytes, IdleTimeout: 30 * time.Second,
		Protocols: new(http.Protocols)}
	server.Protocols.SetHTTP1(true)
	serveError := make(chan error, 1)
	go func() { serveError <- server.Serve(listener) }()
	log.Printf("listening on %s", listener.Addr())

	for {
		select {
		case sig := <-signals:
			if sig == syscall.SIGHUP {
				next, err := loadConfig(*path)
				if err == nil {
					err = h.reload(next)
				}
				if err != nil {
					log.Printf("configuration reload rejected: %v", err)
				} else {
					log.Print("configuration reloaded")
				}
				continue
			}
			return stopRelay(server, h)
		case err := <-serveError:
			if errors.Is(err, http.ErrServerClosed) {
				err = nil
			}
			return errors.Join(err, stopRelay(server, h))
		}
	}
}

func stopRelay(server *http.Server, h *hub) error {
	timeout := 15 * time.Second
	if h.v2 != nil {
		timeout = time.Duration(h.v2.opts.DrainSec+5) * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	// Keep the listener up during the v2 drain to return a retryable 503.
	if h.v2 != nil {
		err := h.shutdown(ctx)
		httpErr := server.Shutdown(ctx)
		if httpErr != nil {
			httpErr = errors.Join(httpErr, server.Close())
		}
		return errors.Join(err, httpErr)
	}
	// Shutdown does not manage hijacked WebSockets. Start both drains together.
	wsDone := make(chan error, 1)
	go func() { wsDone <- h.shutdown(ctx) }()
	httpErr := server.Shutdown(ctx)
	if httpErr != nil {
		httpErr = errors.Join(httpErr, server.Close())
	}
	return errors.Join(httpErr, <-wsDone)
}

func listen(cfg *config) (net.Listener, error) {
	raw, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return nil, err
	}
	return wrapListener(cfg, raw)
}

func wrapListener(cfg *config, raw net.Listener) (net.Listener, error) {
	listener := &limitListener{Listener: raw, slots: make(chan struct{}, cfg.Limits.TCP),
		perIP: cfg.Limits.TCPPerIP, byIP: make(map[netip.Addr]int)}
	listener.updateTrust(cfg)
	if cfg.TLS.Mode == "behind-proxy" {
		return listener, nil
	}
	tlsConfig, fingerprint, err := relayTLS(cfg, false)
	if err != nil {
		_ = listener.Close()
		return nil, err
	}
	log.Printf("relay TLS fingerprint: %s", fingerprint)
	return newHandshakeListener(listener, tlsConfig, time.Duration(cfg.Limits.HandshakeSec)*time.Second), nil
}
