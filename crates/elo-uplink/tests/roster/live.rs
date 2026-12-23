//! Exercise Host::serve through the actual HTTP, WebSocket and Noise codecs.
//! Only the underlying network and the SSH process use in-memory streams.
use super::*;
use crate::{Wire, host::Host, relay::Socket, tunnel};
use elo_relay_transport::ik::{self, Frame, Key};
use futures_util::SinkExt;
use std::time::Duration;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream},
    sync::mpsc::{self, UnboundedReceiver},
    time::{sleep, timeout},
};
use tokio_tungstenite::{
    accept_hdr_async,
    tungstenite::{
        Message,
        handshake::server::{Request, Response},
    },
};

async fn websocket(io: impl crate::Stream + 'static, path: &str, secret: &str) -> Socket {
    accept_hdr_async(Box::new(io) as Wire, |req: &Request, reply: Response| {
        assert_eq!(req.uri().path(), path);
        assert_eq!(req.headers()["authorization"], format!("Bearer {secret}"));
        Ok(reply)
    })
    .await
    .unwrap()
}

async fn respond(f: &Fixture, incoming: &mut UnboundedReceiver<DuplexStream>, body: &[u8]) {
    let mut io = BufReader::new(incoming.recv().await.unwrap());
    let mut lines = (&mut io).lines();
    assert_eq!(
        lines.next_line().await.unwrap().unwrap(),
        "GET /api/v2/space/roster HTTP/1.1"
    );
    let mut auth = None;
    while let Some(line) = lines.next_line().await.unwrap() {
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("authorization")
        {
            auth = Some(value.trim().to_string());
        }
    }
    assert_eq!(
        auth.unwrap(),
        format!("Bearer {}", f.store.secret().unwrap())
    );
    // The network request must not hold the host configuration lock.
    drop(
        timeout(Duration::from_secs(1), f.store.lock())
            .await
            .unwrap()
            .unwrap(),
    );
    let header = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len());
    io.write_all(header.as_bytes()).await.unwrap();
    io.write_all(body).await.unwrap();
}

async fn persisted(f: &Fixture, bytes: &[u8]) {
    while fs::read(f.store.path("roster.json")).ok().as_deref() != Some(bytes) {
        sleep(Duration::from_millis(5)).await;
    }
}

async fn dial(
    ctrl: &mut Socket,
    incoming: &mut UnboundedReceiver<DuplexStream>,
    secret: &str,
    id: &str,
) -> Socket {
    let event = json!({"type":"dial_request", "controlGen":1, "connectionId":id});
    ctrl.send(Message::text(event.to_string())).await.unwrap();
    websocket(incoming.recv().await.unwrap(), "/ws/v2/accept", secret).await
}

async fn push(
    ctrl: &mut Socket,
    incoming: &mut UnboundedReceiver<DuplexStream>,
    f: &Fixture,
    bytes: &[u8],
) {
    // No trusted data comes from the event, even its version is only a hint.
    ctrl.send(Message::text(r#"{"type":"roster_updated","version":999}"#))
        .await
        .unwrap();
    let body = format!(
        r#"{{"found":true,"signed_roster":{}}}"#,
        std::str::from_utf8(bytes).unwrap()
    );
    respond(f, incoming, body.as_bytes()).await;
    persisted(f, bytes).await;
}

async fn denied(
    ctrl: &mut Socket,
    incoming: &mut UnboundedReceiver<DuplexStream>,
    f: &Fixture,
    private: &Key,
    id: &str,
) {
    let mut channel = dial(ctrl, incoming, &f.store.secret().unwrap(), id).await;
    let host = ik::public_key(&f.store.identity().unwrap());
    assert!(
        tunnel::initiate(&mut channel, private, &host, "space", "host_1")
            .await
            .is_err()
    );
}

struct Running {
    ctrl: Socket,
    incoming: UnboundedReceiver<DuplexStream>,
    local: UnboundedReceiver<DuplexStream>,
    server: tokio::task::JoinHandle<Result<()>>,
}

async fn start(f: &Fixture) -> Running {
    start_with(f, |_| {}).await
}

async fn start_with(f: &Fixture, setup: impl FnOnce(&mut Host)) -> Running {
    let (tx, mut incoming) = mpsc::unbounded_channel();
    let (loopback, local) = mpsc::unbounded_channel();
    let mut host = Host::load(f.store.clone(), None).await.unwrap();
    let mut relay = f.cfg.relay().unwrap();
    relay.mock = Some(tx);
    host.mock_relay(relay);
    host.loopback = Some(loopback);
    setup(&mut host);
    let server = tokio::spawn(host.serve());
    let mut ctrl = websocket(
        incoming.recv().await.unwrap(),
        "/ws/v2/host/control",
        &f.store.secret().unwrap(),
    )
    .await;
    ctrl.send(Message::text(r#"{"type":"hello_ack"}"#))
        .await
        .unwrap();
    Running {
        ctrl,
        incoming,
        local,
        server,
    }
}

#[path = "core.rs"]
mod core;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn serve_fetches_at_startup_and_push_adds_then_revokes_live_noise_tunnel() {
    timeout(Duration::from_secs(10), async {
        let f = Fixture::new();
        let secret = f.store.secret().unwrap();
        let (mac, mac_pub) = ik::generate_keypair().unwrap();
        let (ios, ios_pub) = ik::generate_keypair().unwrap();
        let host_pub = ik::public_key(&f.store.identity().unwrap());
        // Even a matching old Phase 1 grant cannot open an anchored host.
        atomic(
            &f.store.path("authorized_clients.json"),
            json!({(encode(&mac_pub)):"legacy"}).to_string().as_bytes(),
        )
        .unwrap();
        let Running {
            mut ctrl,
            mut incoming,
            mut local,
            server,
        } = start(&f).await;
        let initial = f.signed(1, json!([]));
        respond(&f, &mut incoming, &initial).await;
        persisted(&f, &initial).await;
        denied(&mut ctrl, &mut incoming, &f, &mac, "before").await;
        let mut added = device(&encode(&mac_pub), "mac");
        added["host_scope"] = json!(["host_1"]);
        added["ssh_pub"] = json!(ssh_key(7));
        let mut phone = device(&encode(&ios_pub), "ios");
        phone["device_type"] = json!("ios");
        phone["allowed_targets"] = json!(["core"]);
        push(
            &mut ctrl,
            &mut incoming,
            &f,
            &f.signed(2, json!([added, phone])),
        )
        .await;
        denied(&mut ctrl, &mut incoming, &f, &ios, "coreOnly").await;

        let mut channel = dial(&mut ctrl, &mut incoming, &secret, "live").await;
        let mut session = tunnel::initiate(&mut channel, &mac, &host_pub, "space", "host_1")
            .await
            .unwrap();
        let mut ssh = local.recv().await.unwrap();
        let packet = session.seal(&Frame::Data(b"hello".to_vec())).unwrap();
        channel.send(Message::binary(packet)).await.unwrap();
        let mut received = [0; 5];
        ssh.read_exact(&mut received).await.unwrap();
        assert_eq!(&received, b"hello");
        ssh.write_all(b"ok").await.unwrap();
        assert_eq!(
            session
                .open(&tunnel::binary(&mut channel).await.unwrap())
                .unwrap(),
            Frame::Data(b"ok".to_vec())
        );

        timeout(Duration::from_secs(2), async {
            push(&mut ctrl, &mut incoming, &f, &f.signed(3, json!([phone]))).await;
            assert_eq!(ssh.read(&mut received).await.unwrap(), 0);
            assert!(tunnel::binary(&mut channel).await.is_err());
        })
        .await
        .unwrap();
        denied(&mut ctrl, &mut incoming, &f, &mac, "after").await;
        assert!(local.try_recv().is_err());
        let keys = f.store.home().unwrap().join(".ssh/authorized_keys");
        assert!(!fs::read_to_string(keys).unwrap().contains(&ssh_key(7)));
        ctrl.send(Message::text(r#"{"type":"host_revoked"}"#))
            .await
            .unwrap();
        assert!(
            server
                .await
                .unwrap()
                .unwrap_err()
                .is::<crate::relay::Stop>()
        );
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn live_anchor_allows_migration_to_finish_then_retires_legacy_tunnel() {
    timeout(Duration::from_secs(10), async {
        let f = Fixture::new();
        let anchor = f.cfg.anchor().unwrap().unwrap();
        let mut legacy = f.cfg.clone();
        legacy.owner_pub = None;
        legacy.root_epoch = None;
        atomic(
            &f.store.path("config.json"),
            &serde_json::to_vec(&legacy).unwrap(),
        )
        .unwrap();
        let (mac, public) = ik::generate_keypair().unwrap();
        f.store.authorize(&encode(&public), true).await.unwrap();
        let Running {
            mut ctrl,
            mut incoming,
            mut local,
            server,
        } = start(&f).await;
        let mut channel = dial(
            &mut ctrl,
            &mut incoming,
            &f.store.secret().unwrap(),
            "legacy",
        )
        .await;
        let host_pub = ik::public_key(&f.store.identity().unwrap());
        let mut session = tunnel::initiate(&mut channel, &mac, &host_pub, "space", "host_1")
            .await
            .unwrap();
        let mut ssh = local.recv().await.unwrap();

        anchor.install(&f.store, false).await.unwrap();
        respond(&f, &mut incoming, br#"{"found":false}"#).await;
        denied(&mut ctrl, &mut incoming, &f, &mac, "unpublished").await;
        assert!(!f.store.path("roster.json").exists());
        ssh.write_all(b"anchor installed").await.unwrap();
        assert_eq!(
            session
                .open(&tunnel::binary(&mut channel).await.unwrap())
                .unwrap(),
            Frame::Data(b"anchor installed".to_vec())
        );

        push(&mut ctrl, &mut incoming, &f, &f.signed(1, json!([]))).await;
        assert_eq!(ssh.read(&mut [0; 1]).await.unwrap(), 0);
        assert!(tunnel::binary(&mut channel).await.is_err());
        assert_eq!(anchor.summary(&f.store, "host_1").unwrap(), (1, 0));
        ctrl.send(Message::text(r#"{"type":"host_revoked"}"#))
            .await
            .unwrap();
        assert!(server.await.unwrap().is_err());
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn reconnect_catches_missed_revocation_and_an_empty_lookup_cannot_erase_cache() {
    timeout(Duration::from_secs(8), async {
        let f = Fixture::new();
        let (client, key) = ik::generate_keypair().unwrap();
        let mut mac = device(&encode(&key), "grant");
        mac["ssh_pub"] = json!(ssh_key(9));
        let cached = f.signed(9, json!([mac]));
        atomic(&f.store.path("roster.json"), &cached).unwrap();
        let Running {
            mut ctrl,
            mut incoming,
            mut local,
            server,
        } = start(&f).await;
        respond(&f, &mut incoming, br#"{"found":false}"#).await;
        let secret = f.store.secret().unwrap();
        let mut channel = dial(&mut ctrl, &mut incoming, &secret, "cached").await;
        let host_pub = ik::public_key(&f.store.identity().unwrap());
        tunnel::initiate(&mut channel, &client, &host_pub, "space", "host_1")
            .await
            .unwrap();
        let mut ssh = local.recv().await.unwrap();
        let path = f.store.home().unwrap().join(".ssh/authorized_keys");
        assert!(fs::read_to_string(&path).unwrap().contains(&ssh_key(9)));
        assert_eq!(fs::read(f.store.path("roster.json")).unwrap(), cached);

        drop(ctrl);
        let mut ctrl = websocket(
            incoming.recv().await.unwrap(),
            "/ws/v2/host/control",
            &secret,
        )
        .await;
        ctrl.send(Message::text(r#"{"type":"hello_ack"}"#))
            .await
            .unwrap();
        let next = f.signed(10, json!([]));
        respond(&f, &mut incoming, &next).await;
        persisted(&f, &next).await;
        assert_eq!(ssh.read(&mut [0; 1]).await.unwrap(), 0);
        assert!(tunnel::binary(&mut channel).await.is_err());
        assert!(!fs::read_to_string(path).unwrap().contains(&ssh_key(9)));
        ctrl.send(Message::text(r#"{"type":"host_revoked"}"#))
            .await
            .unwrap();
        assert!(server.await.unwrap().is_err());
    })
    .await
    .unwrap();
}
