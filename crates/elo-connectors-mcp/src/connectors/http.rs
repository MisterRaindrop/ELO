use std::{io, time::Duration};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::{Client, RequestBuilder, StatusCode, Upgraded, Version, header};
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::{
    self, Message, WebSocket,
    handshake::{client::generate_key, derive_accept_key},
    protocol::{Role, WebSocketConfig},
};
use url::Url;

pub(crate) fn client() -> CoreResult<Client> {
    Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(25))
        .user_agent(concat!("elo-connectors-mcp/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|_| CoreError::internal("Cannot construct connector HTTP client"))
}

pub(crate) fn validate_base(base: &Url) -> CoreResult<()> {
    if base.scheme() != "https"
        || base.host().is_none()
        || !base.username().is_empty()
        || base.password().is_some()
        || base.query().is_some()
        || base.fragment().is_some()
    {
        return Err(CoreError::invalid_argument(
            "API base must be HTTPS without credentials, query, or fragment",
        ));
    }
    Ok(())
}

pub(crate) fn endpoint(base: &Url, path: &[&str]) -> CoreResult<Url> {
    let mut url = base.clone();
    url.path_segments_mut()
        .map_err(|_| CoreError::invalid_argument("Invalid API base URL"))?
        .pop_if_empty()
        .extend(path);
    Ok(url)
}

pub(crate) fn validate_repository(value: &str, github: bool) -> CoreResult<Vec<&str>> {
    let parts: Vec<_> = value.split('/').collect();
    if parts.len() < 2
        || (github && parts.len() != 2)
        || parts.iter().any(|part| {
            part.is_empty()
                || matches!(*part, "." | "..")
                || !part
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        })
    {
        return Err(CoreError::invalid_argument("Invalid repository path"));
    }
    Ok(parts)
}

pub(crate) async fn request(builder: RequestBuilder) -> CoreResult<Value> {
    let mut response = builder.send().await.map_err(|err| {
        if err.is_timeout() {
            CoreError::retryable(ErrorCode::Timeout, "Connector request timed out")
        } else {
            CoreError::retryable(ErrorCode::Unavailable, "Connector request failed")
        }
    })?;
    let status = response.status();
    if !status.is_success() {
        return Err(match status {
            StatusCode::UNAUTHORIZED => {
                CoreError::new(ErrorCode::Unauthorized, "Connector authentication failed")
            }
            StatusCode::FORBIDDEN => CoreError::forbidden("Connector API denied the request"),
            StatusCode::NOT_FOUND => CoreError::not_found("Connector API resource not found"),
            _ if status.is_server_error() || status == StatusCode::TOO_MANY_REQUESTS => {
                CoreError::retryable(
                    ErrorCode::Unavailable,
                    format!("Connector API returned HTTP {}", status.as_u16()),
                )
            }
            _ => CoreError::invalid_argument(format!(
                "Connector API returned HTTP {}",
                status.as_u16()
            )),
        });
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| {
        CoreError::retryable(ErrorCode::Unavailable, "Cannot read connector response")
    })? {
        if body.len() + chunk.len() > 8 * 1024 * 1024 {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Connector response exceeds 8 MiB",
            ));
        }
        body.extend_from_slice(&chunk);
    }
    if body.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&body)
        .map_err(|_| CoreError::new(ErrorCode::ProtocolError, "Invalid connector JSON response"))
}

pub(crate) fn field<'a>(value: &'a Value, name: &str) -> CoreResult<&'a str> {
    value[name]
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            CoreError::new(
                ErrorCode::ProtocolError,
                format!("Missing connector response field {name}"),
            )
        })
}

pub(crate) fn account_id(value: &Value) -> Option<String> {
    value
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(|| value.as_u64().map(|id| id.to_string()))
}

/// Tungstenite's synchronous framing runs on a dedicated blocking worker.
/// A short read timeout lets gateway drivers check heartbeat and stop signals.
pub(crate) struct GatewaySocket(WebSocket<GatewayIo>);

struct GatewayIo {
    stream: Upgraded,
    runtime: tokio::runtime::Handle,
}

impl io::Read for GatewayIo {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.runtime.block_on(async {
            tokio::time::timeout(Duration::from_millis(250), self.stream.read(buf)).await?
        })
    }
}

impl io::Write for GatewayIo {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(8), self.stream.write(buf)).await?
        })
    }

    fn flush(&mut self) -> io::Result<()> {
        self.runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(8), self.stream.flush()).await?
        })
    }
}

impl GatewaySocket {
    pub(crate) async fn connect(client: &Client, mut url: Url) -> CoreResult<Self> {
        // The reqwest client supplies TLS with the workspace's native trust roots.
        url.set_scheme("https").map_err(|_| gateway_error())?;
        let key = generate_key();
        let response = client
            .get(url)
            .version(Version::HTTP_11)
            .header(header::CONNECTION, "upgrade")
            .header(header::UPGRADE, "websocket")
            .header(header::SEC_WEBSOCKET_VERSION, "13")
            .header(header::SEC_WEBSOCKET_KEY, &key)
            .send()
            .await
            .map_err(|_| gateway_error())?;
        let headers = response.headers();
        let contains_token = |name, expected: &str| {
            headers
                .get_all(name)
                .iter()
                .filter_map(|value| value.to_str().ok())
                .flat_map(|value| value.split(','))
                .any(|token| token.trim().eq_ignore_ascii_case(expected))
        };
        if response.status() != StatusCode::SWITCHING_PROTOCOLS
            || !contains_token(header::CONNECTION, "upgrade")
            || !contains_token(header::UPGRADE, "websocket")
            || !headers
                .get(header::SEC_WEBSOCKET_ACCEPT)
                .is_some_and(|value| value == derive_accept_key(key.as_bytes()).as_str())
            || headers.contains_key(header::SEC_WEBSOCKET_EXTENSIONS)
            || headers.contains_key(header::SEC_WEBSOCKET_PROTOCOL)
        {
            return Err(gateway_error());
        }
        let stream = response.upgrade().await.map_err(|_| gateway_error())?;
        let io = GatewayIo {
            stream,
            runtime: tokio::runtime::Handle::current(),
        };
        let config = WebSocketConfig::default()
            .max_message_size(Some(1024 * 1024))
            .max_frame_size(Some(1024 * 1024));
        Ok(Self(WebSocket::from_raw_socket(
            io,
            Role::Client,
            Some(config),
        )))
    }

    pub(crate) fn read(&mut self) -> CoreResult<Option<Value>> {
        match self.0.read() {
            Ok(Message::Text(text)) => serde_json::from_str(&text)
                .map(Some)
                .map_err(|_| gateway_error()),
            Ok(Message::Ping(_)) => {
                self.0.flush().map_err(|_| gateway_error())?;
                Ok(None)
            }
            Ok(Message::Close(_)) => Err(gateway_error()),
            Ok(_) => Ok(None),
            Err(tungstenite::Error::Io(err))
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                ) =>
            {
                Ok(None)
            }
            Err(_) => Err(gateway_error()),
        }
    }

    pub(crate) fn send(&mut self, value: Value) -> CoreResult<()> {
        self.0
            .send(Message::Text(value.to_string().into()))
            .map_err(|_| gateway_error())
    }
}

pub(crate) fn gateway_error() -> CoreError {
    CoreError::retryable(ErrorCode::Unavailable, "Connector gateway disconnected")
}

pub(crate) fn validate_gateway(
    url: &Url,
    allowed_host: impl FnOnce(&str) -> bool,
) -> CoreResult<()> {
    if url.scheme() != "wss"
        || !url.host_str().is_some_and(allowed_host)
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(CoreError::invalid_argument("Untrusted gateway URL"));
    }
    Ok(())
}
