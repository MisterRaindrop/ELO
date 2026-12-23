use std::time::{Duration, Instant};

use elo_protocol::error::{CoreError, CoreResult};
use reqwest::{Client, Method};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};
use url::Url;

use super::http::{
    GatewaySocket, client, endpoint, field, gateway_error, request, validate_gateway,
};

pub struct DiscordClient(Client);

impl DiscordClient {
    pub fn new() -> CoreResult<Self> {
        Ok(Self(client()?))
    }

    async fn call(
        &self,
        token: &str,
        method: Method,
        path: &[&str],
        body: Option<&Value>,
    ) -> CoreResult<Value> {
        if path
            .iter()
            .any(|part| part.is_empty() || matches!(*part, "." | ".."))
        {
            return Err(CoreError::invalid_argument("Invalid Discord resource ID"));
        }
        let url = endpoint(
            &Url::parse("https://discord.com/api/v10/").expect("static URL"),
            path,
        )?;
        let mut builder = self
            .0
            .request(method, url)
            .header("Authorization", format!("Bot {token}"));
        if let Some(body) = body {
            builder = builder.json(body);
        }
        request(builder).await
    }

    pub async fn identity(&self, token: &str) -> CoreResult<Value> {
        self.call(token, Method::GET, &["users", "@me"], None).await
    }

    pub async fn send_message(&self, token: &str, channel: &str, text: &str) -> CoreResult<Value> {
        self.call(
            token,
            Method::POST,
            &["channels", channel, "messages"],
            Some(&json!({
                "content": text, "allowed_mentions": {"parse": []}
            })),
        )
        .await
    }

    pub async fn gateway_url(&self, token: &str) -> CoreResult<Url> {
        let value = self
            .call(token, Method::GET, &["gateway", "bot"], None)
            .await?;
        gateway_url(field(&value, "url")?)
    }

    pub async fn run_gateway(
        &self,
        token: &str,
        intents: u64,
        events: mpsc::Sender<Value>,
        mut stop: watch::Receiver<bool>,
    ) {
        let mut delay = Duration::from_secs(1);
        let mut session = Session::default();
        while !*stop.borrow() && !events.is_closed() {
            let url = if let Some(url) = &session.resume {
                Ok(url.clone())
            } else {
                tokio::select! {
                    _ = stop.wait_for(|stopped| *stopped) => return,
                    url = self.gateway_url(token) => url,
                }
            };
            let started = Instant::now();
            if let Ok(url) = url
                && let Ok(socket) = GatewaySocket::connect(&self.0, url).await
            {
                let stop = stop.clone();
                let events = events.clone();
                let token = token.to_owned();
                let worker = tokio::task::spawn_blocking(move || {
                    let _ = discord_connection(socket, &token, intents, events, stop, &mut session);
                    session
                });
                session = worker.await.unwrap_or_default();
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

#[derive(Default)]
struct Session {
    resume: Option<Url>,
    id: Option<String>,
    sequence: Option<u64>,
}

fn gateway_url(input: &str) -> CoreResult<Url> {
    let mut url = Url::parse(input).map_err(|_| gateway_error())?;
    validate_gateway(&url, |host| {
        host == "gateway.discord.gg"
            || (host.starts_with("gateway-") && host.ends_with(".discord.gg"))
    })?;
    url.set_query(Some("v=10&encoding=json"));
    Ok(url)
}

fn discord_connection(
    mut socket: GatewaySocket,
    token: &str,
    intents: u64,
    events: mpsc::Sender<Value>,
    stop: watch::Receiver<bool>,
    session: &mut Session,
) -> CoreResult<()> {
    let mut interval = Duration::from_secs(45);
    let mut next = Instant::now() + Duration::from_secs(10);
    let mut hello = false;
    let mut acknowledged = true;
    while !*stop.borrow() && stop.has_changed().is_ok() && !events.is_closed() {
        if Instant::now() >= next {
            if !hello || !acknowledged {
                return Err(gateway_error());
            }
            socket.send(json!({"op": 1, "d": session.sequence}))?;
            acknowledged = false;
            next = Instant::now() + interval;
        }
        let Some(frame) = socket.read()? else {
            continue;
        };
        match frame["op"].as_u64() {
            Some(10) if !hello => {
                let milliseconds = frame["d"]["heartbeat_interval"]
                    .as_u64()
                    .filter(|ms| (100..=180_000).contains(ms))
                    .ok_or_else(gateway_error)?;
                interval = Duration::from_millis(milliseconds);
                next = Instant::now() + interval / 2;
                hello = true;
                if let (Some(id), Some(seq)) = (&session.id, session.sequence) {
                    socket.send(
                        json!({"op": 6, "d": {"token": token, "session_id": id, "seq": seq}}),
                    )?;
                } else {
                    socket.send(json!({"op": 2, "d": {"token": token, "intents": intents,
                        "properties": {"os": std::env::consts::OS, "browser": "elo", "device": "elo"}}}))?;
                }
            }
            Some(0) if hello => {
                if frame["t"] == "READY" {
                    session.id = Some(field(&frame["d"], "session_id")?.to_owned());
                    session.resume = Some(gateway_url(field(&frame["d"], "resume_gateway_url")?)?);
                }
                let seq = frame["s"].as_u64();
                events.try_send(frame).map_err(|_| gateway_error())?;
                session.sequence = seq;
            }
            Some(1) => {
                socket.send(json!({"op": 1, "d": session.sequence}))?;
            }
            Some(11) => acknowledged = true,
            Some(7) => break,
            Some(9) => {
                if frame["d"] != true {
                    *session = Session::default();
                }
                break;
            }
            _ => {}
        }
    }
    Ok(())
}

pub fn is_own_message(event: &Value, bot_user_id: &str) -> bool {
    !bot_user_id.is_empty() && event["author"]["id"] == bot_user_id
}
