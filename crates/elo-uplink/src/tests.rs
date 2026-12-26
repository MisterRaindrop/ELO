use elo_relay_transport::ik::{self, Frame, IkInitiator, IkResponder, Key};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap, fs, io::ErrorKind, os::unix::fs::PermissionsExt, path::Path, sync::Arc,
    time::Duration,
};
use tokio::{
    io::{self, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream},
    net::{TcpListener, UnixStream},
    sync::mpsc::{self, UnboundedReceiver, UnboundedSender},
    time::{Instant, sleep, timeout},
};
use tokio_tungstenite::{
    WebSocketStream, accept_hdr_async,
    tungstenite::{
        Message,
        handshake::server::{Request, Response},
        protocol::Role,
    },
};

use crate::{
    Result, Wire,
    daemon::Daemon,
    desktop::{Config, Credential, LocalCredentialStore, Space},
    host::Host,
    ipc,
    relay::Socket,
    store::{Store, encode},
    tunnel,
};

const HOST: &str = "host_1234567890abcdef";
const ORIGIN: &str = "http://127.0.0.1:34567";

fn mock(
    tx: UnboundedSender<DuplexStream>,
) -> impl FnOnce(&crate::store::HostConfig) -> Result<crate::relay::Relay> {
    move |cfg| {
        let mut relay = cfg.relay()?;
        relay.mock = Some(tx);
        Ok(relay)
    }
}

fn init(public: &Key, port: u16) -> crate::store::Init {
    serde_json::from_value(json!({
        "relay_url":ORIGIN,"space_id":"space","initial_client_pub":encode(public),
        "join_token":"once","ssh_loopback_port":port
    }))
    .unwrap()
}

async fn registration(io: DuplexStream, store: Store, code: u16) -> Value {
    let mut input = BufReader::new(io);
    let mut len = 0;
    let mut line = String::new();
    input.read_line(&mut line).await.unwrap();
    assert_eq!(line, "POST /api/v2/hosts/register HTTP/1.1\r\n");
    loop {
        line.clear();
        input.read_line(&mut line).await.unwrap();
        if line == "\r\n" {
            break;
        }
        if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length: ") {
            len = value.trim().parse().unwrap();
        }
    }
    let mut bytes = vec![0; len];
    input.read_exact(&mut bytes).await.unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["join_token"], "once");
    assert_eq!(
        body["noise_pub_key"],
        encode(&ik::public_key(&store.identity().unwrap()))
    );
    let secret = store.secret().unwrap();
    assert!(!String::from_utf8(bytes).unwrap().contains(&secret));
    assert_eq!(
        body["secret_hash"],
        hex::encode(Sha256::digest(secret.as_bytes()))
    );
    for name in ["identity.key", "host_secret"] {
        assert_eq!(
            store.path(name).metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let response = json!({"host_id":HOST}).to_string();
    input
        .write_all(
            format!(
                "HTTP/1.1 {code} Test\r\nContent-Length: {}\r\n\r\n{response}",
                response.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    body
}

#[tokio::test]
async fn retry_and_concurrent_init_reuse_identity_and_serialize_grants() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join("remote"));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let copy = store.clone();
    let server = tokio::spawn(async move {
        let one = registration(rx.recv().await.unwrap(), copy.clone(), 503).await;
        let two = registration(rx.recv().await.unwrap(), copy, 200).await;
        assert_eq!(one, two);
    });
    let (_, a) = ik::generate_keypair().unwrap();
    let (_, b) = ik::generate_keypair().unwrap();
    assert!(
        store
            .init_with(init(&a, 22), None, mock(tx.clone()))
            .await
            .is_err()
    );
    let (first, second) = tokio::join!(
        store.init_with(init(&a, 22), None, mock(tx.clone())),
        store.init_with(init(&b, 22), None, mock(tx.clone()))
    );
    assert_eq!(first.unwrap(), second.unwrap());
    server.await.unwrap();
    assert_eq!(store.grants().unwrap().len(), 2);
    let mut conflict = init(&b, 22);
    conflict.config.space_id = "different".to_owned();
    assert!(store.init_with(conflict, None, mock(tx)).await.is_err());
    store.reset().await.unwrap();
    assert!(store.grants().unwrap().is_empty());
    assert!(!store.path("identity.key").exists());
}

struct MockKeys(Key);
impl LocalCredentialStore for MockKeys {
    fn read(&self, profile: &str, space: &Space) -> Result<Credential> {
        assert_eq!(profile, "test");
        assert_eq!(space.client_id, "mac");
        Ok(Credential {
            private: self.0,
            token: "mac-secret".into(),
        })
    }
}

type Ws = WebSocketStream<DuplexStream>;
async fn splice(mut a: Ws, mut b: Ws) {
    loop {
        tokio::select! {
            msg=a.next()=>match msg { Some(Ok(msg))=>if b.send(msg).await.is_err(){return}, _=>return },
            msg=b.next()=>match msg { Some(Ok(msg))=>if a.send(msg).await.is_err(){return}, _=>return },
        }
    }
}

// A real HTTP upgrade for each control/events/dial/accept socket. The
// splicer forwards opaque packets and never obtains a Noise key.
async fn mock_server(mut incoming: UnboundedReceiver<DuplexStream>, secret: String) {
    let mut pending = HashMap::new();
    let mut control: Option<Ws> = None;
    let mut count = 0;
    while let Some(stream) = incoming.recv().await {
        let mut uri = None;
        let mut ws = accept_hdr_async(stream, |req: &Request, resp: Response| {
            let url = url::Url::parse(&format!("{ORIGIN}{}", req.uri())).unwrap();
            let host = matches!(url.path(), "/ws/v2/host/control" | "/ws/v2/accept");
            let token = if host { &secret } else { "mac-secret" };
            assert_eq!(req.headers()["authorization"], format!("Bearer {token}"));
            uri = Some(url);
            Ok(resp)
        })
        .await
        .unwrap();
        let uri = uri.unwrap();
        let params: HashMap<_, _> = uri.query_pairs().into_owned().collect();
        match uri.path() {
            "/ws/v2/host/control" => {
                assert_eq!(params["hostId"], HOST);
                assert_eq!(params["bootInstanceId"].len(), 32);
                ws.send(Message::text(r#"{"type":"hello_ack","controlGen":1}"#))
                    .await
                    .unwrap();
                control = Some(ws);
            }
            "/ws/v2/client/events" => {
                assert_eq!(params["clientId"], "mac");
                let event = json!({"type":"hosts_snapshot","snapshotSeq":12,"hosts":[{"host_id":HOST,"online":true,
                    "noise_pub_key":"untrusted"}]});
                ws.send(Message::text(event.to_string())).await.unwrap();
                tokio::spawn(async move { while let Some(Ok(_)) = ws.next().await {} });
            }
            "/ws/v2/dial" => {
                assert_eq!(params["hostId"], HOST);
                assert_eq!(params["clientId"], "mac");
                count += 1;
                let id = format!("pair{count}");
                let msg = json!({"type":"dial_request","connectionId":id,"controlGen":1,"pairId":format!("1_{id}"),"host":"ignore.invalid","port":1234,
                    "deadline_ms":params["deadlineMs"].parse::<u64>().unwrap()});
                pending.insert(id, ws);
                control
                    .as_mut()
                    .unwrap()
                    .send(Message::text(msg.to_string()))
                    .await
                    .unwrap();
            }
            "/ws/v2/accept" => {
                assert_eq!(params["hostId"], HOST);
                assert_eq!(params["controlGen"], "1");
                let client = pending.remove(&params["connectionId"]).unwrap();
                tokio::spawn(splice(client, ws));
            }
            path => panic!("unexpected {path}"),
        }
    }
}

fn write_config(dir: &Path, host_key: &str) {
    fs::create_dir_all(dir).unwrap();
    let doc = json!({"schemaVersion":1,"revision":1,
        "space":{"relayUrl":ORIGIN,"spaceId":"space","enabled":true,"clientId":"mac"},
        "bindings":[{"bindingId":"binding","bindingRevision":1,"localHostId":"local",
           "uplinkHostId":HOST,"noisePubKey":host_key,"spaceId":"space","relayUrl":ORIGIN,
           "boundTarget":{"address":"host name","sshPort":22,"username":"a"},"routePolicy":"auto"}]});
    let hash = hex::encode(Sha256::digest(doc.to_string().as_bytes()));
    let mut text = serde_json::to_string_pretty(&doc).unwrap();
    text.pop();
    text.push_str(&format!(", \"checksum\":\"{hash}\"}}"));
    fs::write(dir.join("host-uplinks.json"), text).unwrap();
    assert!(Config::load(dir).is_ok());
}

fn ipc_pair() -> (Wire, Wire) {
    match UnixStream::pair() {
        Ok((a, b)) => (Box::new(a), Box::new(b)),
        Err(e) if e.kind() == ErrorKind::PermissionDenied => {
            let (a, b) = io::duplex(8192);
            (Box::new(a), Box::new(b))
        }
        Err(e) => panic!("{e}"),
    }
}

fn request(daemon: &Arc<Daemon>) -> Wire {
    let (a, b) = ipc_pair();
    let d = daemon.clone();
    tokio::spawn(async move {
        let _ = d.handle(b).await;
    });
    a
}

async fn rpc(daemon: &Arc<Daemon>, req: Value) -> Value {
    let mut conn = BufReader::new(request(daemon));
    ipc::send(&mut conn, req).await.unwrap();
    ipc::line(&mut conn).await.unwrap()
}

async fn open(daemon: &Arc<Daemon>) -> DuplexStream {
    let conn = ipc::proxy_open(
        request(daemon),
        HOST,
        Instant::now() + Duration::from_secs(4),
    )
    .await
    .unwrap();
    let (stdio, child) = io::duplex(8192);
    let (input, output) = io::split(child);
    tokio::spawn(ipc::pump(conn, input, output));
    stdio
}

enum Loopback {
    Tcp(TcpListener),
    Memory(UnboundedReceiver<DuplexStream>),
}
impl Loopback {
    async fn bind() -> (Self, u16, Option<UnboundedSender<DuplexStream>>) {
        match TcpListener::bind(("127.0.0.1", 0)).await {
            Ok(listener) => {
                let port = listener.local_addr().unwrap().port();
                (Self::Tcp(listener), port, None)
            }
            Err(e) if e.kind() == ErrorKind::PermissionDenied => {
                eprintln!("sandbox denied TCP bind, running loopback over duplex");
                let (tx, rx) = mpsc::unbounded_channel();
                (Self::Memory(rx), 2222, Some(tx))
            }
            Err(e) => panic!("{e}"),
        }
    }

    async fn accept(&mut self) -> Wire {
        match self {
            Self::Tcp(tcp) => Box::new(tcp.accept().await.unwrap().0),
            Self::Memory(rx) => Box::new(rx.recv().await.unwrap()),
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn relay_serve_daemon_proxy_half_close_and_live_revocation() {
    timeout(Duration::from_secs(15), end_to_end())
        .await
        .unwrap();
}

async fn end_to_end() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store(tmp.path().join("remote"));
    let (mut ssh, port, loopback) = Loopback::bind().await;
    let (private, public) = ik::generate_keypair().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (result, _) = tokio::join!(
        store.init_with(init(&public, port), None, mock(tx.clone())),
        async { registration(rx.recv().await.unwrap(), store.clone(), 200).await }
    );
    let registered = result.unwrap();
    let mock = tokio::spawn(mock_server(rx, store.secret().unwrap()));
    let mut host = Host::load(store.clone(), None).await.unwrap();
    let mut relay = store.config().unwrap().relay().unwrap();
    relay.mock = Some(tx.clone());
    host.mock_relay(relay);
    host.loopback = loopback;
    let server = tokio::spawn(host.serve());
    let dir = tmp.path().join("desktop");
    write_config(&dir, registered["host_pub"].as_str().unwrap());
    let mut daemon = Daemon::new(
        dir,
        "/tmp/private/elo.sock".into(),
        "test".into(),
        3,
        None,
        Arc::new(MockKeys(private)),
    );
    daemon.mock = Some(tx);
    let daemon = Arc::new(daemon);
    let d = daemon.clone();
    let events = tokio::spawn(async move { d.events().await });
    loop {
        assert!(!server.is_finished() && !mock.is_finished());
        let reply = rpc(&daemon, json!({"method":"health","id":1})).await;
        assert_eq!(reply["helperEpoch"], 3);
        if reply["result"]["controlOnline"] == true
            && store.path("status.json").exists()
            && fs::read_to_string(store.path("status.json"))
                .unwrap()
                .contains("online")
        {
            break;
        }
        sleep(Duration::from_millis(10)).await;
    }
    let status = rpc(
        &daemon,
        json!({"method":"host_status","params":{"host":HOST}}),
    )
    .await;
    assert_eq!(status["result"]["relayHostOnline"], true);
    let lease = rpc(
        &daemon,
        json!({"method":"resolve_uplink_lease","localHostId":"local"}),
    )
    .await;
    assert_eq!(lease["result"]["bindingRevision"], 1);
    assert_eq!(lease["result"]["generation"], 3);
    assert_eq!(
        lease["result"]["sshPrefixArgs"][5],
        format!(
            "ControlPath={}",
            lease["result"]["controlPath"].as_str().unwrap()
        )
    );
    assert!(
        lease["result"]["sshPrefixArgs"][1]
            .as_str()
            .unwrap()
            .contains("proxy --socket")
    );
    assert_eq!(
        rpc(
            &daemon,
            json!({"method":"open_tunnel","host":HOST,"helperEpoch":2})
        )
        .await["ok"],
        false
    );

    let mut proxy = open(&daemon).await;
    let mut remote = ssh.accept().await;
    let payload: Vec<u8> = (0..300000).map(|n| n as u8).collect();
    let a = async {
        proxy.write_all(&payload).await.unwrap();
        proxy.shutdown().await.unwrap();
        let mut received = Vec::new();
        proxy.read_to_end(&mut received).await.unwrap();
        assert_eq!(
            received,
            [b"SSH-2.0-test\r\n".as_slice(), &payload, b"\0tail\xff"].concat()
        );
    };
    let b = async {
        remote.write_all(b"SSH-2.0-test\r\n").await.unwrap();
        let mut received = Vec::new();
        remote.read_to_end(&mut received).await.unwrap();
        assert_eq!(received, payload);
        remote.write_all(&received).await.unwrap();
        remote.write_all(b"\0tail\xff").await.unwrap();
        remote.shutdown().await.unwrap();
    };
    tokio::join!(a, b);
    let mut live = open(&daemon).await;
    let mut shell = ssh.accept().await;
    let (_, other) = ik::generate_keypair().unwrap();
    store.authorize(&encode(&other), true).await.unwrap();
    store.authorize(&encode(&other), false).await.unwrap();
    live.write_all(b"hello").await.unwrap();
    let mut bytes = [0; 5];
    shell.read_exact(&mut bytes).await.unwrap();
    assert_eq!(&bytes, b"hello");
    store.authorize(&encode(&public), false).await.unwrap();
    assert_eq!(
        timeout(Duration::from_secs(2), shell.read(&mut bytes))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    assert_eq!(
        timeout(Duration::from_secs(2), live.read(&mut bytes))
            .await
            .unwrap()
            .unwrap(),
        0
    );
    assert!(
        ipc::proxy_open(
            request(&daemon),
            HOST,
            Instant::now() + Duration::from_secs(2)
        )
        .await
        .is_err()
    );
    assert!(
        timeout(Duration::from_millis(100), ssh.accept())
            .await
            .is_err()
    );
    assert!(!mock.is_finished());
    store.reset().await.unwrap();
    assert!(
        timeout(Duration::from_secs(2), server)
            .await
            .unwrap()
            .unwrap()
            .is_err()
    );
    events.abort();
    mock.abort();
}

async fn raw_pair() -> (Socket, Socket) {
    let (a, b) = io::duplex(16384);
    let a: Wire = Box::new(a);
    let b: Wire = Box::new(b);
    tokio::join!(
        WebSocketStream::from_raw_socket(a, Role::Client, None),
        WebSocketStream::from_raw_socket(b, Role::Server, None)
    )
}

#[tokio::test(start_paused = true)]
async fn replay_msg1_without_ready_expires_after_five_seconds() {
    let (host, pk) = ik::generate_keypair().unwrap();
    let (mac, _) = ik::generate_keypair().unwrap();
    let (init, one) = IkInitiator::start(&mac, &pk, "s", "h", 0).unwrap();
    let (two, _) = IkResponder::respond(&host, "s", "h", &one, 0, |_| true).unwrap();
    let old = init.finish(&two).unwrap();
    let (_, mut replay) = IkResponder::respond(&host, "s", "h", &one, 0, |_| true).unwrap();
    assert_ne!(old.handshake_hash, replay.handshake_hash);
    let (_attacker, mut socket) = raw_pair().await;
    let start = Instant::now();
    assert!(tunnel::confirm(&mut socket, &mut replay).await.is_err());
    assert_eq!(start.elapsed(), Duration::from_secs(5));
}

async fn bridge_pair(
    flags: u8,
) -> (
    ik::Session,
    Socket,
    DuplexStream,
    tokio::task::JoinHandle<Result<()>>,
) {
    let (host, pk) = ik::generate_keypair().unwrap();
    let (mac, _) = ik::generate_keypair().unwrap();
    let (init, one) = IkInitiator::start(&mac, &pk, "s", "h", flags).unwrap();
    let (two, server) = IkResponder::respond(&host, "s", "h", &one, flags, |_| true).unwrap();
    let client = init.finish_strict(&two).unwrap();
    let (peer, socket) = raw_pair().await;
    let (io, other) = io::duplex(128);
    let task = tokio::spawn(tunnel::bridge(socket, server, io));
    (client, peer, other, task)
}

#[tokio::test(start_paused = true)]
async fn mobile_bridge_allows_one_way_traffic_with_only_relay_pongs() {
    let (mut client, mut peer, _other, task) = bridge_pair(ik::FLAG_MUX_CORE).await;
    let start = Instant::now();
    let packet = tunnel::binary(&mut peer).await.unwrap();
    assert_eq!(client.open(&packet).unwrap(), Frame::Keepalive);
    assert_eq!(start.elapsed(), Duration::from_secs(20));
    // binary() services WebSocket pings like a relay, without sending
    // application data or encrypted keepalive acknowledgements.
    for _ in 0..4 {
        let packet = tunnel::binary(&mut peer).await.unwrap();
        assert_eq!(client.open(&packet).unwrap(), Frame::Keepalive);
    }
    assert_eq!(start.elapsed(), Duration::from_secs(100));
    assert!(!task.is_finished());
    // Stop servicing pings. The last Pong was at 75 or 100s, depending
    // on whether the heartbeat or encrypted keepalive was polled first.
    assert!(
        task.await
            .unwrap()
            .unwrap_err()
            .is::<tokio::time::error::Elapsed>()
    );
    assert!((140..=165).contains(&start.elapsed().as_secs()));
}

#[tokio::test(start_paused = true)]
async fn ssh_relay_pongs_cannot_replace_peer_frames_or_extend_fin_drain() {
    for half_closed in [false, true] {
        let (mut client, mut peer, mut local, task) = bridge_pair(ik::FLAG_MUX_SSH).await;
        let start = Instant::now();
        if half_closed {
            local.shutdown().await.unwrap();
            assert_eq!(
                client
                    .open(&tunnel::binary(&mut peer).await.unwrap())
                    .unwrap(),
                Frame::Fin
            );
        }
        for _ in 0..2 {
            // A relay is still responding even when its SSH peer is gone.
            while !matches!(peer.next().await.unwrap().unwrap(), Message::Ping(_)) {}
            peer.flush().await.unwrap();
            if half_closed {
                peer.send(Message::binary(client.seal(&Frame::Keepalive).unwrap()))
                    .await
                    .unwrap();
            }
        }
        assert!(
            task.await
                .unwrap()
                .unwrap_err()
                .is::<tokio::time::error::Elapsed>()
        );
        assert_eq!(start.elapsed(), Duration::from_secs(65));
    }
}

#[tokio::test(start_paused = true)]
async fn ssh_peer_keepalive_refreshes_timeout_and_data_refreshes_drain() {
    let (mut client, mut peer, mut local, task) = bridge_pair(ik::FLAG_MUX_SSH).await;
    sleep(Duration::from_secs(45)).await;
    peer.send(Message::binary(client.seal(&Frame::Keepalive).unwrap()))
        .await
        .unwrap();
    sleep(Duration::from_secs(45)).await;
    local.shutdown().await.unwrap();
    while client
        .open(&tunnel::binary(&mut peer).await.unwrap())
        .unwrap()
        != Frame::Fin
    {}
    for _ in 0..2 {
        sleep(Duration::from_secs(45)).await;
        peer.send(Message::binary(client.seal(&Frame::Data(vec![1])).unwrap()))
            .await
            .unwrap();
        assert_eq!(local.read_u8().await.unwrap(), 1);
    }
    peer.send(Message::binary(client.seal(&Frame::Fin).unwrap()))
        .await
        .unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test(start_paused = true)]
async fn ssh_remote_fin_bounds_idle_local_drain() {
    let (mut client, mut peer, mut local, task) = bridge_pair(ik::FLAG_MUX_SSH).await;
    let start = Instant::now();
    peer.send(Message::binary(client.seal(&Frame::Fin).unwrap()))
        .await
        .unwrap();
    assert_eq!(local.read(&mut [0; 1]).await.unwrap(), 0);
    assert!(
        task.await
            .unwrap()
            .unwrap_err()
            .to_string()
            .contains("drain")
    );
    assert_eq!(start.elapsed(), Duration::from_secs(65));
}

#[tokio::test(start_paused = true)]
async fn heartbeat_pings_at_15s_expires_at_35s_and_revoked_is_terminal() {
    use crate::relay::{Control, Stop};
    let (ws, mut relay) = raw_pair().await;
    let start = Instant::now();
    let mut control = Control::new(ws);
    let mut next = Box::pin(control.next());
    tokio::select! {
        v=&mut next=>panic!("unexpected {v:?}"),
        m=relay.next()=>assert!(matches!(m,Some(Ok(Message::Ping(_))))),
    }
    assert_eq!(start.elapsed(), Duration::from_secs(15));
    assert!(next.await.unwrap_err().to_string().contains("heartbeat"));
    assert_eq!(start.elapsed(), Duration::from_secs(35));
    let (ws, mut relay) = raw_pair().await;
    relay
        .send(Message::text(r#"{"type":"revoked"}"#))
        .await
        .unwrap();
    assert!(Control::new(ws).next().await.unwrap_err().is::<Stop>());
}

#[tokio::test]
async fn http_upgrade_errors_stop_or_delay_retries() {
    use crate::{
        outbound::ProxyConfig,
        relay::{Backoff, Relay, Stop},
    };
    for status in [401, 403, 429, 503] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut relay = Relay::new(ORIGIN, &ProxyConfig::default(), None, None).unwrap();
        relay.mock = Some(tx);
        let (result, ()) = tokio::join!(relay.ws("/ws/v2/client/events", &[], "token"), async {
            let mut stream = rx.recv().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(stream.read_u8().await.unwrap());
            }
            stream
                .write_all(
                    format!("HTTP/1.1 {status} no\r\nRetry-After: 4\r\nContent-Length: 0\r\n\r\n")
                        .as_bytes(),
                )
                .await
                .unwrap();
        });
        let err = result.err().unwrap();
        if status < 429 {
            assert!(err.is::<Stop>());
        } else {
            let mut wait = Backoff::default();
            for n in 0..12 {
                let ms = wait.delay(&err).as_millis();
                assert!((4000..=4000 + (500 << n).min(30000)).contains(&ms));
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn deadline_only_limits_open_and_buffered_bytes_are_preserved() {
    let (client, _stall) = io::duplex(1024);
    let start = Instant::now();
    assert!(
        ipc::proxy_open(client, HOST, start + Duration::from_millis(100))
            .await
            .is_err()
    );
    assert_eq!(start.elapsed(), Duration::from_millis(100));
    let (client, mut daemon) = io::duplex(1024);
    daemon
        .write_all(b"{\"ok\":true}\n\xff\x00SSH-2.0")
        .await
        .unwrap();
    let mut connection = ipc::proxy_open(client, HOST, Instant::now() + Duration::from_secs(1))
        .await
        .unwrap();
    sleep(Duration::from_secs(60)).await;
    let mut buf = [0; 9];
    connection.read_exact(&mut buf).await.unwrap();
    assert_eq!(&buf, b"\xff\x00SSH-2.0");
}

#[test]
fn checksum_and_binding_key_cannot_be_overridden_by_corrupted_input() {
    let dir = tempfile::tempdir().unwrap();
    write_config(dir.path(), &encode(&[3; 32]));
    let path = dir.path().join("host-uplinks.json");
    let text = fs::read_to_string(&path).unwrap();
    fs::write(&path, text.replace("host name", "other host")).unwrap();
    assert!(Config::load(dir.path()).is_err());
}

// Generate a short-lived fixture instead of checking a TLS key into git.
// Only this test invokes openssl. Both production TLS paths use rustls.
#[tokio::test]
async fn https_and_wss_share_explicit_ca_and_enforced_leaf_pin() {
    use crate::{outbound::ProxyConfig, relay::Relay};
    use rustls::{
        ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    };
    use tokio_rustls::TlsAcceptor;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    fs::write(dir.join("cert.cnf"),"[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=relay.test\n[ext]\nsubjectAltName=DNS:relay.test\nbasicConstraints=CA:FALSE\n").unwrap();
    let output = std::process::Command::new("openssl")
        .current_dir(dir)
        .args([
            "req", "-new", "-x509", "-nodes", "-newkey", "rsa:2048", "-keyout", "key", "-out",
            "cert", "-days", "1", "-config", "cert.cnf",
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let cert = CertificateDer::from_pem_file(dir.join("cert")).unwrap();
    let pin = hex::encode(Sha256::digest(cert.as_ref()));
    let key = PrivateKeyDer::from_pem_file(dir.join("key")).unwrap();
    #[allow(deprecated)]
    let server =
        ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .unwrap();
    let accept = TlsAcceptor::from(Arc::new(server));
    let wrong = "00".repeat(32);
    for (ca, pin, allowed) in [
        (Some(dir.join("cert")), None, true),
        (None, Some(&pin), true),
        (Some(dir.join("cert")), Some(&wrong), false),
    ] {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut relay = Relay::new(
            "https://relay.test",
            &ProxyConfig::default(),
            ca.as_deref(),
            pin.map(String::as_str),
        )
        .unwrap();
        relay.mock = Some(tx);
        for ws in [true, false] {
            let mock = async {
                let stream = accept.accept(rx.recv().await.unwrap()).await;
                if !allowed {
                    assert!(stream.is_err());
                    return;
                }
                let mut stream = stream.unwrap();
                if ws {
                    tokio_tungstenite::accept_async(stream).await.unwrap();
                } else {
                    let mut data = Vec::new();
                    while !data.ends_with(b"\r\n\r\n") {
                        data.push(stream.read_u8().await.unwrap());
                    }
                    let mut body = [0; 2];
                    stream.read_exact(&mut body).await.unwrap();
                    stream
                        .write_all(
                            b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n{\"host_id\":\"h\"}",
                        )
                        .await
                        .unwrap();
                }
            };
            let req = async {
                if ws {
                    relay.ws("/ws/v2/dial", &[], "test").await.is_ok()
                } else {
                    relay.register(json!({})).await.is_ok()
                }
            };
            let (ok, ()) = tokio::join!(req, mock);
            assert_eq!(ok, allowed);
        }
    }
}
