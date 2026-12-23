# ELO Web Remote

> **Status: Experimental / Preview**
>
> ELO Web Remote is an experimental Progressive Web App (PWA) client for the headless `elo-core serve` gateway. Interfaces, pairing flows, and deployment recommendations may evolve before general availability.

## Overview

Web Remote provides a lightweight browser UI for interacting with a running `elo-core serve` instance:

- Triage inbox threads across **Inbox**, **Working**, and **Settled** shelves.
- Inspect hosts, sessions, Git worktrees, usage summaries, and live terminal scrollback.
- Review and resolve pending tool approvals and ephemeral secret requests.
- Inspect, diff, and restore session checkpoints.
- Open scoped read-only `/guest/<token>` shared conversation links.

## Security Model

### 1. HTTPS Required Outside Loopback

- `normalizeServerUrl()` defaults bare hostnames without a scheme to `https://` for non-loopback hosts, and to `http://` **only** for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`).
- Explicit plain `http://` gateway URLs for non-loopback hosts are rejected on the client so bearer tokens, approvals, and ephemeral secrets are never transmitted in cleartext over a network.
- For remote access, bind `elo-core serve` to loopback (`127.0.0.1`) behind a TLS-terminating reverse proxy (such as Caddy, nginx, or Tailscale Serve) and pass `--pairing-address https://<your-host>`.

### 2. Session-Scoped Token Storage

- Device bearer tokens are stored in `window.sessionStorage` (key: `elo-web-remote:session`) rather than `window.localStorage`.
- Tokens survive page reloads within the same browser tab/session and are automatically cleared when the tab or browser session closes.
- Any legacy `localStorage` entry under `elo-web-remote:session` is automatically removed on session load, save, and sign-out.
- Ephemeral secret values submitted through `SecretRequestModal` are masked, cleared immediately on submit/decline/unmount, and never persisted to browser storage.

### 3. Content Security Policy (CSP)

- `apps/web-remote/index.html` ships a restrictive `<meta http-equiv="Content-Security-Policy">` policy:
  - `default-src 'self'` and `script-src 'self'` (no inline scripts or `eval`).
  - `style-src 'self' 'unsafe-inline'` (required for component inline styles).
  - `connect-src 'self' https: wss: http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*`.
  - `object-src 'none'`, `base-uri 'self'`, and `form-action 'self'`.
- Because `frame-ancestors` is ignored in `<meta>` CSP tags by browsers, clickjacking protection is enforced via HTTP headers (`X-Frame-Options: DENY` from `elo-core serve`). When deploying behind a reverse proxy, also set `Content-Security-Policy: frame-ancestors 'none'` at the HTTP layer.

### 4. Gateway Origin Checks & HTTP Hardening

`elo-core serve` enforces server-side protections on the gateway router:

- **Strict same-origin enforcement**: Any request carrying an `Origin` header must match the request's `Host`/authority origin; foreign origins receive `403 Forbidden` (no wildcard CORS).
- **Response headers**: `/v1/*` API responses include `Cache-Control: no-store`; all responses include `Vary: Origin`, `X-Content-Type-Options: nosniff`, and `X-Frame-Options: DENY`.
- **Static asset isolation**: `--static-dir` paths are canonicalized, dotfiles and path traversals are rejected, and serving from profile/runtime data directories is refused.
- **Private bind guard**: Binding `elo-core serve` to a public or wildcard address requires an explicit `--allow-public` flag.

## Development & Build Commands

Web Remote shares dependencies with the repository root (`package.json`). Run all commands from the repository root after `npm install`.

### Start the Vite dev server

Starts on `http://localhost:5178` and proxies `/v1` requests to `http://127.0.0.1:7420`:

```bash
npx vite --config apps/web-remote/vite.config.ts
```

### Build the production static bundle

Outputs the static PWA bundle to `out/web-remote/`:

```bash
npx vite build --config apps/web-remote/vite.config.ts
```

### Serve with `elo-core serve` (local loopback)

```bash
cargo run -p elo-core -- serve \
  --bind 127.0.0.1 \
  --port 7420 \
  --static-dir out/web-remote \
  --print-pairing
```

### Type-check and run tests

```bash
npx tsc --noEmit -p apps/web-remote/tsconfig.json
npx vitest run --configLoader runner apps/web-remote/src/
```
