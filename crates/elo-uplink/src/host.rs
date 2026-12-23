use std::{
    fs,
    net::Ipv4Addr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

use elo_relay_transport::{
    ik::{self, FLAG_MUX_CORE, FLAG_MUX_SSH, Frame, IkResponder, Key},
    uds_preamble::UdsPreamble,
    valid_identifier,
};
use futures_util::SinkExt;
use serde_json::{Value, json};
use tokio::{
    net::{TcpStream, UnixDatagram, UnixStream},
    sync::{Notify, Semaphore},
    task::JoinSet,
    time::{Instant, interval, sleep, timeout_at},
};
use tokio_tungstenite::tungstenite::Message;

use crate::{
    Result, Wire,
    relay::{Backoff, Control, HANDSHAKE, Relay, Stop},
    roster::{CoreGrant, Policy},
    store::{HostConfig, Store, atomic, encode, exclusive, random_id, remove},
    tunnel,
};

mod core;

enum Target {
    Ssh,
    Core(CoreGrant),
}

pub struct Host {
    store: Store,
    cfg: HostConfig,
    private: Key,
    secret: String,
    relay: Relay,
    boot: String,
    policy: Mutex<Policy>,
    refresh: Notify,
    #[cfg(test)]
    pub loopback: Option<tokio::sync::mpsc::UnboundedSender<tokio::io::DuplexStream>>,
    #[cfg(test)]
    pub core_loopback: Option<tokio::sync::mpsc::UnboundedSender<(PathBuf, UnixStream)>>,
}

impl Host {
    pub async fn load(store: Store, ca: Option<PathBuf>) -> Result<Self> {
        let lock = store.lock().await?;
        if !store.path("config.json").try_exists()? {
            return Err(Stop::Uninitialized.into());
        }
        let mut cfg = store.config()?;
        if cfg.host_id.is_empty() || cfg.ssh_loopback_port == 0 {
            return Err(Stop::Uninitialized.into());
        }
        cfg.ca_cert_path = ca.or(cfg.ca_cert_path);
        let private = store.identity()?;
        let secret = store.secret()?;
        drop(lock);
        Ok(Self {
            private,
            secret,
            store,
            relay: cfg.relay()?,
            cfg,
            boot: random_id(),
            policy: Mutex::default(),
            refresh: Notify::new(),
            #[cfg(test)]
            loopback: None,
            #[cfg(test)]
            core_loopback: None,
        })
    }

    #[cfg(test)]
    pub fn mock_relay(&mut self, relay: Relay) {
        self.relay = relay;
    }

    async fn ssh(&self) -> Result<Wire> {
        #[cfg(test)]
        if let Some(tx) = &self.loopback {
            let (a, b) = tokio::io::duplex(8192);
            tx.send(b).map_err(|_| "loopback refused")?;
            return Ok(Box::new(a));
        }
        // The control message supplies no address or port. Even a malicious
        // authenticated relay cannot select the target.
        let tcp = TcpStream::connect((Ipv4Addr::LOCALHOST, self.cfg.ssh_loopback_port)).await?;
        tcp.set_nodelay(true)?;
        Ok(Box::new(tcp))
    }

    async fn core_stream(&self, path: PathBuf) -> Result<UnixStream> {
        #[cfg(test)]
        if let Some(tx) = &self.core_loopback {
            let (local, peer) = UnixStream::pair()?;
            tx.send((path, peer)).map_err(|_| "Core loopback refused")?;
            return Ok(local);
        }
        Ok(UnixStream::connect(path).await?)
    }

    async fn core(&self, cfg: &HostConfig, client_pub: Key, grant: CoreGrant) -> Result<Wire> {
        let preamble = UdsPreamble {
            flags: 0,
            space_id: cfg.space_id.clone(),
            host_id: cfg.host_id.clone(),
            client_pub,
            grant_id: grant.grant_id,
            mobile_scope: grant.mobile_scope,
        }
        .encode()?;
        let stream = self.core_stream(cfg.core_socket(&self.store)?).await?;
        // SAFETY: geteuid has no preconditions.
        core::prepare(stream, unsafe { libc::geteuid() }, &preamble).await
    }

    async fn connect_target(
        &self,
        cfg: &HostConfig,
        target: Target,
        client: Key,
        end: Instant,
    ) -> std::result::Result<Wire, &'static str> {
        match target {
            Target::Ssh => timeout_at(end, self.ssh())
                .await
                .map_err(|_| "loopback_timeout")?
                .map_err(|_| "loopback_refused"),
            Target::Core(_) if !cfg.core_enabled => Err("core_not_enabled"),
            Target::Core(grant) => timeout_at(end, self.core(cfg, client, grant))
                .await
                .map_err(|_| "core_unavailable")?
                .map_err(|_| "core_unavailable"),
        }
    }

    // Caller holds .lock. Never use a policy from another host or trust root.
    fn checked_config(&self) -> Result<HostConfig> {
        if self.store.identity().ok() != Some(self.private) {
            return Err(Stop::Uninitialized.into());
        }
        let cfg = self.store.config()?;
        if cfg.host_id != self.cfg.host_id || cfg.space_id != self.cfg.space_id {
            return Err(Stop::Uninitialized.into());
        }
        Ok(cfg)
    }

    fn reload(&self) -> Result<HostConfig> {
        let cfg = self.checked_config()?;
        let mut policy = self.policy.lock().unwrap();
        if policy.reload(&self.store, &cfg)? && policy.anchored() {
            self.refresh.notify_one();
        }
        Ok(cfg)
    }

    // Serialize GETs, with one pending invalidation if an update arrives
    // during a request. Never block the control heartbeat or hold .lock on I/O.
    async fn sync_rosters(&self) -> Result<()> {
        let mut backoff = Backoff::default();
        loop {
            self.refresh.notified().await;
            if !self.policy.lock().unwrap().anchored() {
                continue;
            }
            let result = match self.relay.roster(&self.secret).await {
                Ok(None) => Ok(()),
                Ok(Some(bytes)) => {
                    let _lock = self.store.lock().await?;
                    let cfg = self.reload()?;
                    self.policy
                        .lock()
                        .unwrap()
                        .update(&self.store, &cfg, &bytes)
                }
                Err(err) => Err(err),
            };
            if let Err(err) = result {
                eprintln!("roster: {err}");
                tokio::select! {
                    _ = sleep(backoff.delay(&err)) => (),
                    _ = self.refresh.notified() => (),
                }
                self.refresh.notify_one();
            } else {
                backoff = Backoff::default();
            }
        }
    }

    async fn accept(&self, request: &Value) -> Result<()> {
        let mut params = vec![("hostId", self.cfg.host_id.as_str())];
        let generation;
        if let (Some(id), Some(gen_id)) = (
            request["connectionId"].as_str(),
            request["controlGen"].as_u64(),
        ) {
            if !valid_identifier(id) {
                return Err("invalid connection id".into());
            }
            generation = gen_id.to_string();
            params.extend([("connectionId", id), ("controlGen", generation.as_str())]);
        } else {
            let id = request["pairId"]
                .as_str()
                .or_else(|| request["pair_id"].as_str())
                .filter(|id| valid_identifier(id))
                .ok_or("invalid pair id")?;
            params.push(("pairId", id));
        }
        let ms = request["deadline_ms"]
            .as_u64()
            .or_else(|| request["deadlineMs"].as_u64())
            .unwrap_or(30000)
            .min(45000);
        let deadline = Instant::now() + Duration::from_millis(ms);
        let mut ws = timeout_at(
            deadline,
            self.relay.ws("/ws/v2/accept", &params, &self.secret),
        )
        .await??;
        let end = deadline.min(Instant::now() + HANDSHAKE);
        let msg = timeout_at(end, tunnel::binary(&mut ws)).await??;
        let (reply, mut session, target, mut revoked) = {
            let _lock = timeout_at(end, self.store.lock()).await??;
            self.reload()?;
            let mut policy = self.policy.lock().unwrap();
            // The IK callback sees only the authenticated key. Bind the
            // negotiated target under this same lock before releasing msg2.
            let (reply, session) = IkResponder::respond(
                &self.private,
                &self.cfg.space_id,
                &self.cfg.host_id,
                &msg,
                FLAG_MUX_SSH | FLAG_MUX_CORE,
                |pk| policy.knows_client(&encode(pk)),
            )?;
            let client = encode(&session.peer);
            let (target, revoked) = match session.selected_flags {
                FLAG_MUX_SSH => policy
                    .subscribe_ssh(&client, &self.cfg.host_id)
                    .map(|revoked| (Target::Ssh, revoked)),
                FLAG_MUX_CORE => policy
                    .subscribe_core(&client, &self.cfg.host_id)
                    .map(|(grant, revoked)| (Target::Core(grant), revoked)),
                _ => None,
            }
            .ok_or(ik::Error::Unauthorized)?;
            (reply, session, target, revoked)
        };
        tokio::select! {
            biased;
            _ = revoked.changed() => return Err("authorization revoked".into()),
            result = async {
                timeout_at(end, ws.send(Message::binary(reply.to_vec()))).await??;
                timeout_at(end, tunnel::confirm(&mut ws, &mut session)).await?
            } => result?,
        }
        // Catch a legacy revoke or local re-anchor during the handshake,
        // even if the reload datagram hasn't arrived yet.
        let cfg = {
            let _lock = timeout_at(end, self.store.lock()).await??;
            self.reload()?
        };
        tokio::select! {
            biased;
            _ = revoked.changed() => Err("authorization revoked".into()),
            result = async {
                let local = self.connect_target(&cfg, target, session.peer, end).await;
                let ack = match &local {
                    Ok(_) => Frame::ReadyAck { ok: 1, err: String::new() },
                    Err(err) => Frame::ReadyAck { ok: 0, err: (*err).into() },
                };
                timeout_at(deadline, ws.send(Message::binary(session.seal(&ack)?))).await??;
                match local {
                    Ok(stream) => tunnel::bridge(ws, session, stream).await,
                    Err(_) => {
                        timeout_at(deadline, ws.close(None)).await??;
                        Ok(())
                    }
                }
            } => result,
        }
    }

    async fn status(&self, state: &str) -> Result<()> {
        let _lock = self.store.lock().await?;
        let status = json!({"pid":std::process::id(),"boot_instance_id":self.boot,"host_id":self.cfg.host_id,
                            "version":env!("CARGO_PKG_VERSION"),"state":state});
        atomic(
            &self.store.path("status.json"),
            &serde_json::to_vec(&status)?,
        )
    }

    async fn control(self: &Arc<Self>) -> Result<()> {
        let mut backoff = Backoff::default();
        let mut tasks = JoinSet::new();
        let mut initial = true;
        let permits = Arc::new(Semaphore::new(64));
        loop {
            let started = Instant::now();
            let run = async {
                let ws = self
                    .relay
                    .ws(
                        "/ws/v2/host/control",
                        &[
                            ("hostId", &self.cfg.host_id),
                            ("bootInstanceId", &self.boot),
                        ],
                        &self.secret,
                    )
                    .await?;
                let mut channel = Control::new(ws);
                // HTTP 101 precedes durable activation on the Go server.
                // Do not promote an upgrade until it has acknowledged us.
                let mut online = false;
                let activation = Instant::now() + Duration::from_secs(15);
                loop {
                    tokio::select! {
                        _ = tokio::time::sleep_until(activation), if !online => return Err("missing hello_ack".into()),
                        message = channel.next() => {
                            let event = message?;
                            let kind=event["type"].as_str();
                            if !online && matches!(kind,Some("hello_ack"|"dial_request")) {
                                // Subscribe before fetching the snapshot so a publication
                                // during startup or reconnect cannot fall between the two.
                                self.refresh.notify_one();
                                initial = false;
                                self.status("online").await?;
                                online=true;
                            }
                            match kind {
                                Some("host_revoked") => return Err(Stop::Revoked.into()),
                                Some("identity_conflict"|"host_conflict") => return Err(Stop::Conflict.into()),
                                Some("roster_updated") => self.refresh.notify_one(),
                                Some("dial_request") => {
                                    let Ok(permit) = permits.clone().try_acquire_owned() else {continue};
                                    let this = self.clone();
                                    tasks.spawn(async move {
                                        let _permit = permit;
                                        this.accept(&event).await
                                    });
                                }
                                _ => ()
                            }
                        }
                        Some(result) = tasks.join_next(), if !tasks.is_empty() => {
                            if let Ok(Err(err)) = result {
                                if err.is::<Stop>() {return Err(err);}
                                eprintln!("pair: {err}");
                            }
                        }
                    }
                }
            };
            let Err::<(), crate::Error>(err) = run.await else {
                return Ok(());
            };
            if err.is::<Stop>() {
                self.status(&err.to_string()).await?;
                return Err(err);
            }
            if initial {
                // Still try the startup GET if only HTTP is reachable.
                self.refresh.notify_one();
                initial = false;
            }
            self.status("reconnecting").await?;
            if started.elapsed() >= Duration::from_secs(35) {
                backoff = Backoff::default();
            }
            eprintln!("host control: {err}");
            sleep(backoff.delay(&err)).await;
        }
    }

    pub async fn serve(self) -> Result<()> {
        let this = Arc::new(self);
        let store = &this.store;
        let lock = store.lock().await?;
        let _instance = exclusive(&store.path(".serve.lock"))?;
        let cfg = this.checked_config()?;
        this.policy.lock().unwrap().reload(store, &cfg)?;
        let pid = store.path("serve.pid");
        atomic(&pid, std::process::id().to_string().as_bytes())?;
        let sock = store.path("reload.sock");
        remove(&sock)?;
        let listener = UnixDatagram::bind(&sock).ok();
        drop(lock);
        this.status("connecting").await?;
        let watch_changes = async {
            let mut tick = interval(Duration::from_millis(if listener.is_some() {
                1000
            } else {
                75
            }));
            let mut buf = [0; 32];
            loop {
                tokio::select! {
                    _ = tick.tick() => (),
                    _ = async {listener.as_ref().unwrap().recv(&mut buf).await}, if listener.is_some() => (),
                }
                let _lock = store.lock().await?;
                this.reload()?;
                this.policy.lock().unwrap().flush_keys(store);
                if fs::read_to_string(store.path("stop")).ok().as_ref() == Some(&this.boot) {
                    return Ok(());
                }
            }
        };
        let result = {
            tokio::select! {
                result = watch_changes => result,
                result = this.control() => result,
                result = this.sync_rosters() => result,
            }
        };
        let _lock = store.lock().await?;
        remove(&pid)?;
        remove(&sock)?;
        result
    }
}
