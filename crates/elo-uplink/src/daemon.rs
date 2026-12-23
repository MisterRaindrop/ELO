use elo_relay_transport::ik::Session;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::BufReader,
    sync::{Semaphore, watch},
    task::JoinSet,
    time::{Instant, sleep, timeout, timeout_at},
};

use crate::{
    Error, Result, Wire,
    desktop::{Config, LocalCredentialStore, Space, SshInvocationBuilder},
    ipc::{self, LocalIPCTransport},
    outbound::ProxyConfig,
    relay::{Backoff, Control, HANDSHAKE, Relay, Socket, Stop},
    store::decode,
    tunnel,
};

#[derive(Default)]
struct Events {
    online: bool,
    seq: Option<u64>,
    hosts: Vec<Value>,
    error: Option<String>,
    blocked: bool,
}

fn host_id(value: &Value) -> Option<&str> {
    ["host_id", "hostId", "uplinkHostId", "id"]
        .iter()
        .find_map(|key| value[key].as_str())
}

impl Events {
    fn update(&mut self, event: Value) -> Result<()> {
        let kind = event["type"].as_str().unwrap_or_default();
        let seq = event["snapshot_seq"]
            .as_u64()
            .or_else(|| event["snapshotSeq"].as_u64());
        if let (Some(prev), Some(n)) = (self.seq, seq)
            && n <= prev
        {
            return Ok(());
        }
        match kind {
            "hosts_snapshot" => {
                self.hosts = event["hosts"].as_array().ok_or("invalid snapshot")?.clone();
                self.online = true;
                self.error = None;
                self.blocked = false;
            }
            "host_online" | "host_offline" | "host_status" | "identity_conflict"
            | "host_updated" | "host_conflict" | "host_revoked" => {
                if !self.online {
                    return Err("snapshot required before delta".into());
                }
                if let (Some(prev), Some(n)) = (self.seq, seq)
                    && Some(n) != prev.checked_add(1)
                {
                    return Err("snapshot sequence gap".into());
                }
                let mut value = event.get("host").cloned().unwrap_or_else(|| event.clone());
                let id = host_id(&value).ok_or("missing event host")?.to_owned();
                if kind == "host_online" {
                    value["online"] = json!(true);
                }
                if kind == "host_offline" {
                    value["online"] = json!(false);
                }
                if kind == "host_revoked" {
                    value["status"] = json!("revoked");
                    value["online"] = json!(false);
                }
                if matches!(kind, "identity_conflict" | "host_conflict") {
                    value["identity_conflict"] = json!(true);
                }
                self.hosts.retain(|h| host_id(h) != Some(&id));
                self.hosts.push(value);
            }
            _ => return Ok(()),
        }
        self.seq = seq.or(self.seq);
        Ok(())
    }
    fn find(&self, id: &str) -> Option<&Value> {
        self.hosts.iter().find(|h| host_id(h) == Some(id))
    }

    fn credential_state(&self) -> Option<&'static str> {
        match self.error.as_deref() {
            Some("CredentialLocked") => Some("locked"),
            Some("CredentialMissing") => Some("missing"),
            Some("InteractionRequired") => Some("interaction-required"),
            _ if self.online => Some("ready"),
            _ => None,
        }
    }

    fn allowed(&self, id: &str) -> Result<()> {
        if self.blocked {
            return Err("events authentication blocked".into());
        }
        if let Some(host) = self.find(id)
            && (host["identity_conflict"] == true
                || host["identityConflict"] == true
                || matches!(
                    host["status"].as_str(),
                    Some("identity_conflict" | "revoked")
                ))
        {
            return Err("host identity_conflict or revoked".into());
        }
        Ok(())
    }
}

pub struct Daemon {
    dir: PathBuf,
    socket: PathBuf,
    profile: String,
    epoch: u64,
    ca: Option<PathBuf>,
    keys: Arc<dyn LocalCredentialStore>,
    proxies: watch::Sender<ProxyConfig>,
    events: Mutex<Events>,
    cold: Mutex<HashMap<String, Arc<Semaphore>>>,
    #[cfg(test)]
    pub mock: Option<tokio::sync::mpsc::UnboundedSender<tokio::io::DuplexStream>>,
}

impl Daemon {
    pub fn new(
        dir: PathBuf,
        socket: PathBuf,
        profile: String,
        epoch: u64,
        ca: Option<PathBuf>,
        keys: Arc<dyn LocalCredentialStore>,
    ) -> Self {
        Self {
            dir,
            socket,
            profile,
            epoch,
            ca,
            keys,
            proxies: watch::channel(ProxyConfig::default()).0,
            events: Mutex::default(),
            cold: Mutex::default(),
            #[cfg(test)]
            mock: None,
        }
    }

    async fn connection(&self, space: &Space) -> Result<(Relay, crate::desktop::Credential)> {
        let mut proxy = self.proxies.borrow().clone();
        proxy.bypass_system_proxy |= space.bypass_system_proxy;
        let ca = self
            .ca
            .clone()
            .or_else(|| space.custom_ca_cert_path.clone());
        let keys = self.keys.clone();
        let profile = self.profile.clone();
        let space = space.clone();
        let (relay, credentials) = tokio::task::spawn_blocking(move || {
            let creds = keys.read(&profile, &space)?;
            let relay = Relay::new(
                &space.relay_url,
                &proxy,
                ca.as_deref(),
                space.fingerprint.as_deref(),
            )?;
            Ok::<_, Error>((relay, creds))
        })
        .await??;
        #[cfg(test)]
        let relay = {
            let mut relay = relay;
            relay.mock = self.mock.clone();
            relay
        };
        Ok((relay, credentials))
    }

    async fn event_stream(&self, space: &Space) -> Result<()> {
        let (relay, creds) = self.connection(space).await?;
        let ws = relay
            .ws(
                "/ws/v2/client/events",
                &[("clientId", &space.client_id)],
                &creds.token,
            )
            .await?;
        let mut control = Control::new(ws);
        let mut first = true;
        loop {
            let event = if first {
                timeout(Duration::from_secs(35), control.next()).await??
            } else {
                control.next().await?
            };
            if first && event["type"] != "hosts_snapshot" {
                return Err("expected hosts_snapshot".into());
            }
            self.events.lock().unwrap().update(event)?;
            first = false;
        }
    }

    pub async fn events(&self) {
        let mut proxy = self.proxies.subscribe();
        let mut backoff = Backoff::default();
        loop {
            let start = Instant::now();
            let space = Config::load(&self.dir).map(|cfg| cfg.space);
            let original = space.as_ref().ok().cloned();
            let monitor = async {
                loop {
                    sleep(Duration::from_secs(1)).await;
                    if Config::load(&self.dir).ok().map(|c| c.space) != original {
                        return;
                    }
                }
            };
            let attempt = async {
                let err = match space {
                    Ok(space) => self.event_stream(&space).await.unwrap_err(),
                    Err(err) => err,
                };
                let blocked = err.is::<Stop>();
                *self.events.lock().unwrap() = Events {
                    error: Some(err.to_string()),
                    blocked,
                    ..Events::default()
                };
                if blocked {
                    std::future::pending::<()>().await;
                }
                if start.elapsed() >= Duration::from_secs(35) {
                    backoff = Backoff::default();
                }
                sleep(backoff.delay(&err)).await;
            };
            tokio::select! {
                _=monitor => (),
                _=proxy.changed()=>(),
                _=attempt=>continue,
            }
            *self.events.lock().unwrap() = Events::default();
            backoff = Backoff::default();
        }
    }

    async fn dial(&self, id: &str, end: Instant) -> Result<(Socket, Session)> {
        let cfg = Config::load(&self.dir)?;
        let binding = cfg.binding(id, false)?;
        self.events.lock().unwrap().allowed(id)?;
        let permits = self
            .cold
            .lock()
            .unwrap()
            .entry(id.to_owned())
            .or_insert_with(|| Arc::new(Semaphore::new(4)))
            .clone();
        let _permit = permits.acquire().await?;
        let (relay, creds) = self.connection(&cfg.space).await?;
        let ms = end
            .saturating_duration_since(Instant::now())
            .as_millis()
            .to_string();
        let mut ws = relay
            .ws(
                "/ws/v2/dial",
                &[
                    ("clientId", &cfg.space.client_id),
                    ("hostId", id),
                    ("deadlineMs", &ms),
                ],
                &creds.token,
            )
            .await?;
        let public = decode(&binding.noise_pub_key)?;
        let session = timeout(
            HANDSHAKE,
            tunnel::initiate(&mut ws, &creds.private, &public, &cfg.space.space_id, id),
        )
        .await??;
        let current = Config::load(&self.dir)?;
        if current.space != cfg.space || current.binding(id, false)? != binding {
            return Err("binding changed during dial".into());
        }
        self.events.lock().unwrap().allowed(id)?;
        Ok((ws, session))
    }

    fn rpc(&self, method: &str, p: &Value, ms: u64) -> Result<Value> {
        let host = target(p);
        match method {
            "health" => {
                let events = self.events.lock().unwrap();
                Ok(
                    json!({"healthy":true,"profile":self.profile,"helperEpoch":self.epoch,
                    "controlOnline":events.online,"snapshot_seq":events.seq,"lastError":events.error,
                    "credentialState":events.credential_state(),
                    "proxyRefreshRequired":events.error.is_some() && !events.blocked && events.credential_state().is_none()}),
                )
            }
            "version" => Ok(json!({"version":env!("CARGO_PKG_VERSION"),"protocol":2})),
            "set_proxy_config" => {
                let cfg: ProxyConfig = serde_json::from_value(p.clone())?;
                self.proxies.send_replace(cfg);
                Ok(json!({"updated":true}))
            }
            "list_hosts" => {
                let ev = self.events.lock().unwrap();
                Ok(json!({"hosts":ev.hosts,"snapshot_seq":ev.seq,"online":ev.online}))
            }
            "host_status" | "resolve_uplink_lease" => {
                let cfg = Config::load(&self.dir)?;
                let binding = cfg.binding(
                    host?,
                    p.get("localHostId").is_some() || p.get("local_host_id").is_some(),
                )?;
                if p.get("bindingRevision")
                    .is_some_and(|v| v != binding.binding_revision)
                    || p.get("bindingId").is_some_and(|v| v != &binding.binding_id)
                {
                    return Err("stale binding".into());
                }
                let ev = self.events.lock().unwrap();
                let id = &binding.uplink_host_id;
                if method == "host_status" {
                    let entry = ev.find(id);
                    return Ok(
                        json!({"host":entry,"localHostId":binding.local_host_id,"uplinkHostId":id,
                        "relayHostOnline":ev.online && entry.is_some_and(|h| h["online"]==true),
                        "lastError":ev.error,"credentialState":ev.credential_state(),
                        "identityConflict":entry.is_some_and(|h|h["identity_conflict"]==true || h["status"]=="identity_conflict")}),
                    );
                }
                ev.allowed(id)?;
                SshInvocationBuilder {
                    socket: &self.socket,
                    profile: &self.profile,
                    epoch: self.epoch,
                    control_dir: self.socket.parent().ok_or("missing socket directory")?,
                }
                .lease(binding, ms)
            }
            _ => Err("unknown RPC method".into()),
        }
    }

    pub async fn handle(&self, io: Wire) -> Result<()> {
        let mut io = BufReader::new(io);
        let req = timeout(Duration::from_secs(5), ipc::line(&mut io)).await??;
        let method = req["method"].as_str().unwrap_or_default();
        let params = req.get("params").unwrap_or(&req);
        let ms = params["deadline_ms"]
            .as_u64()
            .or_else(|| params["deadlineMs"].as_u64())
            .unwrap_or(30000)
            .min(45000);
        let end = Instant::now() + Duration::from_millis(ms);
        let mut tunnel = None;
        let run = async {
            if req
                .get("helperEpoch")
                .or_else(|| params.get("helperEpoch"))
                .is_some_and(|v| v != self.epoch)
            {
                return Err("stale helper epoch".into());
            }
            if ms == 0 {
                return Err("deadline expired".into());
            }
            if method == "open_tunnel" {
                tunnel = Some(timeout_at(end, self.dial(target(params)?, end)).await??);
                Ok(json!({"ready":true}))
            } else {
                self.rpc(method, params, ms)
            }
        }
        .await;
        let mut reply = match run {
            Ok(value) => json!({"ok":true,"result":value}),
            Err(err) => json!({"ok":false,"error":err.to_string()}),
        };
        reply["helperEpoch"] = json!(self.epoch);
        if let Some(id) = req.get("id") {
            reply["id"] = id.clone();
        }
        timeout(Duration::from_secs(5), ipc::send(&mut io, reply)).await??;
        if let Some((ws, session)) = tunnel {
            tunnel::bridge(ws, session, io).await?;
        }
        Ok(())
    }

    pub async fn run(
        self: Arc<Self>,
        listener: LocalIPCTransport,
        parent: libc::pid_t,
    ) -> Result<()> {
        let mut tasks = JoinSet::new();
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        let events = self.events();
        tokio::pin!(events);
        loop {
            tokio::select! {
                _=tick.tick()=>if unsafe{libc::getppid()}!=parent || parent<=1 {return Ok(());},
                _=&mut events=>return Err("events stopped".into()),
                _=tasks.join_next(), if !tasks.is_empty()=>(),
                conn=listener.accept(), if tasks.len()<256=>{
                    let daemon=self.clone();
                    if let Ok(io)=conn {tasks.spawn(async move{daemon.handle(io).await});}
                }
            }
        }
    }
}

fn target(p: &Value) -> Result<&str> {
    [
        "localHostId",
        "local_host_id",
        "host",
        "uplinkHostId",
        "hostId",
        "host_id",
    ]
    .iter()
    .find_map(|key| p[key].as_str())
    .ok_or_else(|| "missing host".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn snapshot_ordering_scoped_revocation_and_resync() {
        let mut ev = Events::default();
        let delta = json!({"type":"host_offline","snapshotSeq":4,"host":{"host_id":"h"}});
        assert!(ev.update(delta.clone()).is_err());
        ev.update(json!({"type":"hosts_snapshot","snapshotSeq":4,"hosts":[{"host_id":"h","online":true}]})).unwrap();
        ev.update(delta).unwrap();
        assert_eq!(ev.find("h").unwrap()["online"], true);
        ev.update(json!({"type":"host_revoked","snapshotSeq":5,"host":{"host_id":"other"}}))
            .unwrap();
        assert!(ev.allowed("other").is_err());
        assert!(ev.allowed("h").is_ok());
        assert!(
            ev.update(json!({"type":"host_online","snapshotSeq":7,"host":{"host_id":"h"}}))
                .is_err()
        );
        let mut after_restart = Events::default();
        after_restart.update(json!({"type":"hosts_snapshot","snapshotSeq":1,"hosts":[{"host_id":"h","identity_conflict":true}]})).unwrap();
        assert!(after_restart.allowed("h").is_err());
    }
}
