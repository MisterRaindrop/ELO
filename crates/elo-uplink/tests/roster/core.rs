//! Live Host::serve with the relay fixture and a local elo-core endpoint.
use super::*;
use elo_relay_transport::{
    ik::{FLAG_MUX_CORE, FLAG_MUX_SSH, IkInitiator, Session},
    uds_preamble::{UDS_PREAMBLE_MAGIC, UDS_PREAMBLE_VERSION, UdsPreamble},
};
use futures_util::StreamExt;
use std::{io::ErrorKind, path::PathBuf};
use tokio::net::{UnixListener, UnixStream};

fn configure(f: &mut Fixture, enabled: bool) -> PathBuf {
    let path = f.store.home().unwrap().join("mobile.sock");
    f.cfg.core_enabled = enabled;
    f.cfg.core_uds_path = Some(path.to_str().unwrap().to_owned());
    atomic(
        &f.store.path("config.json"),
        &serde_json::to_vec(&f.cfg).unwrap(),
    )
    .unwrap();
    path
}

fn phone(public: &Key) -> Value {
    let mut d = device(&encode(public), "grant_ios");
    d["device_type"] = json!("ios");
    d["allowed_targets"] = json!(["core"]);
    d["mobile_scope"] = json!("read-only");
    d["host_scope"] = json!(["host_1"]);
    d
}

impl Running {
    async fn offer(&mut self, f: &Fixture, key: &Key, id: &str, flag: u8) -> (Socket, IkInitiator) {
        let mut ws = dial(
            &mut self.ctrl,
            &mut self.incoming,
            &f.store.secret().unwrap(),
            id,
        )
        .await;
        let host_pub = ik::public_key(&f.store.identity().unwrap());
        let (init, msg) = IkInitiator::start(key, &host_pub, "space", "host_1", flag).unwrap();
        ws.send(Message::binary(msg.to_vec())).await.unwrap();
        (ws, init)
    }

    async fn deny(&mut self, f: &Fixture, key: &Key, id: &str, flag: u8) {
        let (mut ws, _) = self.offer(f, key, id, flag).await;
        // No msg2 may be released, even if this key can use the other target.
        assert!(tunnel::binary(&mut ws).await.is_err());
        assert!(self.local.try_recv().is_err());
    }

    async fn core(&mut self, f: &Fixture, key: &Key, id: &str) -> (Socket, Session) {
        let (mut ws, init) = self.offer(f, key, id, FLAG_MUX_CORE).await;
        let session = init
            .finish_strict(&tunnel::binary(&mut ws).await.unwrap())
            .unwrap();
        assert_eq!(session.selected_flags, FLAG_MUX_CORE);
        (ws, session)
    }

    async fn stop(mut self) {
        self.ctrl
            .send(Message::text(r#"{"type":"host_revoked"}"#))
            .await
            .unwrap();
        assert!(
            self.server
                .await
                .unwrap()
                .unwrap_err()
                .is::<crate::relay::Stop>()
        );
    }
}

async fn send(ws: &mut Socket, session: &mut Session, frame: Frame) {
    ws.send(Message::binary(session.seal(&frame).unwrap()))
        .await
        .unwrap();
}

async fn ready(ws: &mut Socket, session: &mut Session, expected_error: &str) {
    send(ws, session, Frame::Ready(session.handshake_hash)).await;
    let ack = session.open(&tunnel::binary(ws).await.unwrap()).unwrap();
    assert_eq!(
        ack,
        Frame::ReadyAck {
            ok: u8::from(expected_error.is_empty()),
            err: expected_error.into(),
        }
    );
}

#[tokio::test]
async fn disabled_and_missing_core_return_encrypted_errors_then_close() {
    timeout(Duration::from_secs(10), async {
        for (enabled, err) in [(false, "core_not_enabled"), (true, "core_unavailable")] {
            let mut f = Fixture::new();
            configure(&mut f, enabled);
            let (key, public) = ik::generate_keypair().unwrap();
            let mut host = start(&f).await;
            let roster = f.signed(1, json!([phone(&public)]));
            respond(&f, &mut host.incoming, &roster).await;
            persisted(&f, &roster).await;
            let (mut ws, mut session) = host.core(&f, &key, "core").await;
            ready(&mut ws, &mut session, err).await;
            assert!(matches!(ws.next().await, Some(Ok(Message::Close(_)))));
            assert!(host.local.try_recv().is_err());
            host.stop().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn legacy_grant_cannot_open_core_even_when_enabled() {
    timeout(Duration::from_secs(5), async {
        let mut f = Fixture::new();
        f.cfg.owner_pub = None;
        f.cfg.root_epoch = None;
        configure(&mut f, true);
        let (key, public) = ik::generate_keypair().unwrap();
        f.store.authorize(&encode(&public), true).await.unwrap();
        let mut host = start(&f).await;
        host.deny(&f, &key, "legacy", FLAG_MUX_CORE).await;
        host.stop().await;
    })
    .await
    .unwrap();
}

enum Endpoint {
    Listener(UnixListener),
    // Some macOS sandboxes deny bind. Only replace connect, keeping a real
    // kernel socket, peer credential check, preamble and bridge in both cases.
    Pair(PathBuf, UnboundedReceiver<(PathBuf, UnixStream)>),
}

impl Endpoint {
    async fn start(f: &mut Fixture) -> (Running, Self) {
        let path = configure(f, true);
        match UnixListener::bind(&path) {
            Ok(listener) => (start(f).await, Self::Listener(listener)),
            Err(e) if e.kind() == ErrorKind::PermissionDenied => {
                eprintln!("sandbox denied UnixListener bind, using UnixStream::pair");
                let (tx, rx) = mpsc::unbounded_channel();
                let host = start_with(f, |host| host.core_loopback = Some(tx)).await;
                (host, Self::Pair(path, rx))
            }
            Err(e) => panic!("bind {}: {e}", path.display()),
        }
    }

    async fn accept(&mut self) -> UnixStream {
        match self {
            Self::Listener(listener) => listener.accept().await.unwrap().0,
            Self::Pair(expected, rx) => {
                let (path, peer) = rx.recv().await.unwrap();
                assert_eq!(&path, expected);
                peer
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn core_requires_matching_grant_and_ready_then_bridges_and_revokes_parallel_pairs() {
    timeout(Duration::from_secs(10), async {
        let mut f = Fixture::new();
        let (mut host, mut endpoint) = Endpoint::start(&mut f).await;
        let (ios, ios_pub) = ik::generate_keypair().unwrap();
        let (mac, mac_pub) = ik::generate_keypair().unwrap();
        let mut ssh = device(&encode(&mac_pub), "mac");
        ssh["allowed_targets"] = json!(["ssh"]);
        let mut ios_device = phone(&ios_pub);
        let roster = f.signed(1, json!([ios_device, ssh]));
        respond(&f, &mut host.incoming, &roster).await;
        persisted(&f, &roster).await;
        host.deny(&f, &mac, "ssh_only", FLAG_MUX_CORE).await;
        host.deny(&f, &ios, "core_only", FLAG_MUX_SSH).await;

        let (mut bad, mut session) = host.core(&f, &ios, "bad_ready").await;
        let mut wrong_hash = session.handshake_hash;
        wrong_hash[0] ^= 1;
        send(&mut bad, &mut session, Frame::Ready(wrong_hash)).await;
        assert!(tunnel::binary(&mut bad).await.is_err());

        let expected = UdsPreamble {
            flags: 0,
            space_id: "space".into(),
            host_id: "host_1".into(),
            client_pub: ios_pub,
            grant_id: "grant_ios".into(),
            mobile_scope: "read-only".into(),
        }
        .encode()
        .unwrap();
        let mut pairs = Vec::new();
        for id in ["interactive", "bulk"] {
            let (mut ws, mut session) = host.core(&f, &ios, id).await;
            assert!(
                timeout(Duration::from_millis(30), endpoint.accept())
                    .await
                    .is_err()
            );
            ready(&mut ws, &mut session, "").await;
            let mut uds = endpoint.accept().await;
            assert_eq!(uds.peer_cred().unwrap().uid(), unsafe { libc::geteuid() });
            let mut header = vec![0; expected.len()];
            uds.read_exact(&mut header).await.unwrap();
            assert_eq!(&header[..4], &UDS_PREAMBLE_MAGIC);
            assert_eq!(header[4], UDS_PREAMBLE_VERSION);
            assert_eq!(header, expected);

            // Arbitrary bytes, including a record split across Noise messages.
            for part in [b"\x00".as_slice(), b"\x03\xff\x00a"] {
                send(&mut ws, &mut session, Frame::Data(part.to_vec())).await;
            }
            let mut bytes = [0; 5];
            uds.read_exact(&mut bytes).await.unwrap();
            assert_eq!(&bytes, b"\x00\x03\xff\x00a");
            // A full 65,520-byte record cannot fit in one Noise Data frame.
            let mut record = 65_518u16.to_be_bytes().to_vec();
            record.extend((0..=255u8).cycle().take(65_518));
            let (sent, reply) = tokio::join!(uds.write_all(&record), async {
                let mut reply = Vec::new();
                while reply.len() < record.len() {
                    let frame = session
                        .open(&tunnel::binary(&mut ws).await.unwrap())
                        .unwrap();
                    let Frame::Data(bytes) = frame else {
                        panic!("expected data")
                    };
                    reply.extend(bytes);
                }
                reply
            });
            sent.unwrap();
            assert_eq!(reply, record);
            pairs.push((ws, uds));
        }
        assert!(host.local.try_recv().is_err());

        ios_device["allowed_targets"] = json!(["ssh"]);
        timeout(Duration::from_secs(2), async {
            push(
                &mut host.ctrl,
                &mut host.incoming,
                &f,
                &f.signed(2, json!([ios_device, ssh])),
            )
            .await;
            for (mut ws, mut uds) in pairs {
                assert_eq!(uds.read(&mut [0; 1]).await.unwrap(), 0);
                assert!(tunnel::binary(&mut ws).await.is_err());
            }
        })
        .await
        .unwrap();
        host.deny(&f, &ios, "revoked", FLAG_MUX_CORE).await;
        host.stop().await;
    })
    .await
    .unwrap();
}
