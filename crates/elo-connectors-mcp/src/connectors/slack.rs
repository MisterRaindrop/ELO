use std::time::{Duration, Instant};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use reqwest::Client;
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use url::Url;

use super::http::{GatewaySocket, client, field, gateway_error, request, validate_gateway};

pub struct SlackClient(Client);

impl SlackClient {
    pub fn new() -> CoreResult<Self> {
        Ok(Self(client()?))
    }

    pub async fn call(&self, token: &str, method: &str, args: &Value) -> CoreResult<Value> {
        if !method
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_alphanumeric()))
        {
            return Err(CoreError::invalid_argument("Invalid Slack API method"));
        }
        let value = request(
            self.0
                .post(format!("https://slack.com/api/{method}"))
                .bearer_auth(token)
                .json(args),
        )
        .await?;
        if value["ok"] != true {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "Slack API rejected the request",
            ));
        }
        Ok(value)
    }

    pub async fn auth(&self, token: &str) -> CoreResult<Value> {
        self.call(token, "auth.test", &json!({})).await
    }

    pub async fn post_message(
        &self,
        token: &str,
        channel: &str,
        text: &str,
        thread: Option<&str>,
    ) -> CoreResult<Value> {
        let mut args = json!({"channel": channel, "text": text});
        if let Some(thread) = thread {
            args["thread_ts"] = json!(thread);
        }
        self.call(token, "chat.postMessage", &args).await
    }

    pub async fn socket_url(&self, app_token: &str) -> CoreResult<Url> {
        let value = self
            .call(app_token, "apps.connections.open", &json!({}))
            .await?;
        let url = Url::parse(field(&value, "url")?).map_err(|_| gateway_error())?;
        validate_socket_url(&url)?;
        Ok(url)
    }

    /// Reconnects with a fresh Socket Mode URL after a failure or server restart.
    pub async fn run_socket(
        &self,
        app_token: &str,
        events: mpsc::Sender<Value>,
        mut stop: watch::Receiver<bool>,
    ) {
        let mut delay = Duration::from_secs(1);
        while !*stop.borrow() && !events.is_closed() {
            let url = tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                url = self.socket_url(app_token) => url,
            };
            let started = Instant::now();
            if let Ok(url) = url
                && let Ok(socket) = GatewaySocket::connect(&self.0, url).await
            {
                let events = events.clone();
                let stop = stop.clone();
                let _ = tokio::task::spawn_blocking(move || slack_connection(socket, events, stop))
                    .await;
            }
            if started.elapsed() >= Duration::from_secs(60) {
                delay = Duration::from_secs(1);
            }
            tokio::select! {
                _ = stop.wait_for(|stopped| *stopped) => return,
                _ = tokio::time::sleep(delay) => {}
            }
            delay = (delay * 2).min(Duration::from_secs(60));
        }
    }
}

fn validate_socket_url(url: &Url) -> CoreResult<()> {
    validate_gateway(url, |host| {
        host == "wss-primary.slack.com" || host == "wss-backup.slack.com" || host == "wss.slack.com"
    })
}

fn slack_connection(
    mut socket: GatewaySocket,
    events: mpsc::Sender<Value>,
    stop: watch::Receiver<bool>,
) -> CoreResult<()> {
    while !*stop.borrow() && stop.has_changed().is_ok() && !events.is_closed() {
        let Some(frame) = socket.read()? else {
            continue;
        };
        if frame["type"] == "disconnect" {
            break;
        }
        if let Some(id) = frame["envelope_id"].as_str() {
            events
                .try_send(frame["payload"].clone())
                .map_err(|_| gateway_error())?;
            socket.send(json!({"envelope_id": id}))?;
        }
    }
    Ok(())
}

pub fn is_own_message(event: &Value, user_id: &str, bot_id: &str) -> bool {
    (!user_id.is_empty() && event["user"] == user_id)
        || (!bot_id.is_empty() && event["bot_id"] == bot_id)
}
