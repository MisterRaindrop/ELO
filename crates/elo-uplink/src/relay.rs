use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    Request,
    body::Bytes,
    header::{AUTHORIZATION, CONTENT_TYPE, HOST, RETRY_AFTER},
};
use hyper_util::rt::TokioIo;
use rand::Rng;
use rustls::pki_types::ServerName;
use serde_json::Value;
use std::{
    path::Path,
    sync::Arc,
    time::{Duration, SystemTime},
};
use tokio::time::{Instant, sleep_until, timeout};
use tokio_rustls::TlsConnector;
use tokio_tungstenite::{
    WebSocketStream,
    tungstenite::{self, Message, client::IntoClientRequest, protocol::WebSocketConfig},
};
use url::Url;

use crate::{
    Error, Result, Wire,
    outbound::{OutboundProxy, ProxyConfig, hostname},
    tls,
};

pub type Socket = WebSocketStream<Wire>;
pub const DIAL: Duration = Duration::from_secs(15);
pub const HANDSHAKE: Duration = Duration::from_secs(10);
pub const WRITE: Duration = Duration::from_secs(20);

#[derive(Clone)]
pub struct Relay {
    url: Url,
    outbound: OutboundProxy,
    tls: Option<Arc<rustls::ClientConfig>>,
    #[cfg(test)]
    pub mock: Option<tokio::sync::mpsc::UnboundedSender<tokio::io::DuplexStream>>,
}

pub fn endpoint(raw: &str) -> Result<Url> {
    let mut url = Url::parse(raw)?;
    if url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || url.path() != "/"
    {
        return Err("expected a relay origin without credentials, path or query".into());
    }
    let scheme = match url.scheme() {
        "https" | "wss" => "https",
        "http" | "ws" if matches!(hostname(&url), "127.0.0.1" | "::1" | "localhost") => "http",
        _ => return Err("relay requires HTTPS/WSS".into()),
    };
    url.set_scheme(scheme).map_err(|_| "invalid relay scheme")?;
    Ok(url)
}

impl Relay {
    pub fn new(
        raw: &str,
        proxy: &ProxyConfig,
        ca: Option<&Path>,
        pin: Option<&str>,
    ) -> Result<Self> {
        let url = endpoint(raw)?;
        // Plaintext is only allowed on a direct local development socket.
        // Never carry its bearer credentials through a system proxy.
        let direct = ProxyConfig {
            bypass_system_proxy: true,
            ..Default::default()
        };
        let outbound = OutboundProxy::new(
            if url.scheme() == "https" {
                proxy
            } else {
                &direct
            },
            hostname(&url),
            url.port_or_known_default().unwrap(),
        )?;
        let tls = if url.scheme() == "https" {
            Some(tls::config(ca, pin)?)
        } else if pin.is_some() || ca.is_some() {
            return Err("TLS configuration requires https".into());
        } else {
            None
        };
        Ok(Self {
            url,
            outbound,
            tls,
            #[cfg(test)]
            mock: None,
        })
    }

    async fn connect(&self) -> Result<Wire> {
        let host = hostname(&self.url);
        let connect = self
            .outbound
            .connect(host, self.url.port_or_known_default().unwrap());
        #[cfg(test)]
        let io: Wire = if let Some(ch) = &self.mock {
            let (a, b) = tokio::io::duplex(16384);
            ch.send(b).map_err(|_| "mock relay offline")?;
            Box::new(a)
        } else {
            connect.await?
        };
        #[cfg(not(test))]
        let io = connect.await?;
        if let Some(cfg) = &self.tls {
            let tls = TlsConnector::from(cfg.clone());
            return Ok(Box::new(
                tls.connect(ServerName::try_from(host.to_owned())?, io)
                    .await?,
            ));
        }
        Ok(io)
    }

    pub async fn register(&self, body: Value) -> Result<String> {
        let io = self.connect().await?;
        let (mut sender, connection) =
            hyper::client::conn::http1::handshake(TokioIo::new(io)).await?;
        tokio::spawn(connection);
        let authority = &self.url[url::Position::BeforeHost..url::Position::AfterPort];
        let req = Request::post("/api/v2/hosts/register")
            .header(HOST, authority)
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(serde_json::to_vec(&body)?)))?;
        let response = sender.send_request(req).await?;
        if !response.status().is_success() {
            return Err(format!("registration failed: HTTP {}", response.status()).into());
        }
        let bytes = Limited::new(response.into_body(), 65536)
            .collect()
            .await?
            .to_bytes();
        let json: Value = serde_json::from_slice(&bytes)?;
        if let Some(space) = json.get("space_id")
            && space != &body["space_id"]
        {
            return Err("relay registration returned a different Space".into());
        }
        let id = json
            .get("host_id")
            .or_else(|| json.get("hostId"))
            .and_then(Value::as_str)
            .filter(|id| elo_relay_transport::valid_identifier(id))
            .ok_or("invalid registered host_id")?;
        Ok(id.to_owned())
    }

    fn bearer(token: &str) -> Result<hyper::header::HeaderValue> {
        let mut auth = hyper::header::HeaderValue::from_str(&format!("Bearer {token}"))?;
        auth.set_sensitive(true);
        Ok(auth)
    }

    pub async fn roster(&self, secret: &str) -> Result<Option<Bytes>> {
        timeout(DIAL, async {
            let io = self.connect().await?;
            let (mut sender, connection) =
                hyper::client::conn::http1::handshake(TokioIo::new(io)).await?;
            tokio::spawn(connection);
            let authority = &self.url[url::Position::BeforeHost..url::Position::AfterPort];
            let req = Request::get("/api/v2/space/roster")
                .header(HOST, authority)
                .header(AUTHORIZATION, Self::bearer(secret)?)
                .body(Full::new(Bytes::new()))?;
            let response = sender.send_request(req).await?;
            if !response.status().is_success() {
                return Err(format!("roster fetch failed: HTTP {}", response.status()).into());
            }
            let bytes = Limited::new(response.into_body(), 1024 * 1024)
                .collect()
                .await?
                .to_bytes();
            // moshi-relay wraps the signed document in a lookup result. A
            // missing first publication is not a signed revocation.
            let body: Value = serde_json::from_slice(&bytes)?;
            if body.get("roster").is_some() {
                return Ok(Some(bytes));
            }
            if body["found"] == false {
                return Ok(None);
            }
            let signed = body.get("signed_roster").ok_or("missing signed_roster")?;
            Ok(Some(serde_json::to_vec(signed)?.into()))
        })
        .await?
    }

    pub async fn ws(&self, path: &str, params: &[(&str, &str)], token: &str) -> Result<Socket> {
        let mut url = self.url.join(path)?;
        url.set_scheme(if self.tls.is_some() { "wss" } else { "ws" })
            .map_err(|_| "invalid WS scheme")?;
        url.query_pairs_mut().extend_pairs(params);
        let mut req = url.as_str().into_client_request()?;
        req.headers_mut()
            .insert(AUTHORIZATION, Self::bearer(token)?);
        let limit = if path.ends_with("events") {
            1024 * 1024
        } else {
            65535
        };
        let cfg = WebSocketConfig::default()
            .read_buffer_size(16384)
            .write_buffer_size(16384)
            .max_message_size(Some(limit))
            .max_frame_size(Some(limit));
        let open = async {
            let io = self.connect().await?;
            match tokio_tungstenite::client_async_with_config(req, io, Some(cfg)).await {
                Ok((socket, _)) => Ok(socket),
                Err(tungstenite::Error::Http(response)) => {
                    let code = response.status().as_u16();
                    if matches!(code, 401 | 403) {
                        return Err(Stop::Revoked.into());
                    }
                    if code == 409 && path == "/ws/v2/host/control" {
                        return Err(Stop::Conflict.into());
                    }
                    if let Some(delay) = response
                        .headers()
                        .get(RETRY_AFTER)
                        .and_then(|v| v.to_str().ok())
                        .and_then(retry_after)
                    {
                        return Err(RetryAfter(delay).into());
                    }
                    Err(format!("WebSocket upgrade failed: HTTP {code}").into())
                }
                Err(e) => Err(e.into()),
            }
        };
        timeout(DIAL, open).await?
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Stop {
    #[error("relay credentials rejected or revoked")]
    Revoked,
    #[error("identity_conflict")]
    Conflict,
    #[error("host identity reset or not initialized")]
    Uninitialized,
}

#[derive(Debug, thiserror::Error)]
#[error("relay unavailable, retry after {0:?}")]
struct RetryAfter(Duration);

fn retry_after(value: &str) -> Option<Duration> {
    value.parse().ok().map(Duration::from_secs).or_else(|| {
        httpdate::parse_http_date(value)
            .ok()
            .map(|when| when.duration_since(SystemTime::now()).unwrap_or_default())
    })
}

#[derive(Default)]
pub struct Backoff(u32);

impl Backoff {
    pub fn delay(&mut self, err: &Error) -> Duration {
        let max = (500u64 << self.0.min(6)).min(30_000);
        self.0 = self.0.saturating_add(1);
        let jitter = Duration::from_millis(rand::rng().random_range(0..=max));
        let floor = err
            .downcast_ref::<RetryAfter>()
            .map(|d| d.0)
            .unwrap_or_default();
        floor.saturating_add(jitter)
    }
}

pub struct Control {
    ws: Socket,
    ping: Instant,
    expires: Instant,
}

impl Control {
    pub fn new(ws: Socket) -> Self {
        let now = Instant::now();
        Self {
            ws,
            ping: now + Duration::from_secs(15),
            expires: now + Duration::from_secs(35),
        }
    }

    pub async fn next(&mut self) -> Result<Value> {
        loop {
            tokio::select! {
                biased;
                _ = sleep_until(self.expires) => return Err("heartbeat expired".into()),
                _ = sleep_until(self.ping) => {
                    timeout(Duration::from_secs(5),self.ws.send(Message::Ping(Bytes::new()))).await??;
                    self.ping = Instant::now()+Duration::from_secs(15);
                },
                msg = self.ws.next() => {
                    let msg = msg.ok_or("control channel closed")??;
                    match msg {
                        Message::Close(reason) => {
                            if let Some(frame) = reason {
                                if frame.reason.contains("identity_conflict") {return Err(Stop::Conflict.into());}
                                if matches!(u16::from(frame.code),4001|4003|4401|4403) || frame.reason.contains("revoked") {return Err(Stop::Revoked.into());}
                            }
                            return Err("control closed".into());
                        }
                        Message::Ping(_) => timeout(Duration::from_secs(5),self.ws.flush()).await??,
                        Message::Pong(_) => self.expires = Instant::now()+Duration::from_secs(35),
                        Message::Text(_) | Message::Binary(_) => {
                            let event: Value = serde_json::from_slice(&msg.into_data())?;
                            let kind = event["type"].as_str();
                            let code = event["code"].as_str().or_else(||event["error"].as_str());
                            match kind.filter(|ty| *ty!="error").or(code) {
                                Some("revoked"|"client_revoked") => return Err(Stop::Revoked.into()),
                                Some("identity_conflict") if event.get("host_id").is_none() && event.get("hostId").is_none() => return Err(Stop::Conflict.into()),
                                _ => return Ok(event),
                            }
                        }
                        _ => (),
                    }
                }
            }
        }
    }
}
