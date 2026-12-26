use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreResult, ErrorCode};
use elo_protocol::rpc::RpcRequest;
use elo_protocol::traits::CoreModule;
use elo_terminal_delivery::delivery::{
    AuthorityVersion, RESTORE_CAPTURE_TIMEOUT_MS, RESTORE_QUEUE_LIMIT_CHARS, ReconnectAction,
    ResetReason, TerminalPty, ViewerHandle,
};
use elo_terminal_delivery::scheduler::{ACK_SILENCE_MS, PRODUCER_HIGH_WATER_CHARS, utf16_chars};
use elo_terminal_delivery::{
    AuthorityScreen, DeliveryEvent, ScreenSize, TerminalDelivery, TerminalDeliveryModule,
};
use serde_json::{Value, json};
use tokio::sync::Barrier;

#[derive(Debug, PartialEq, Eq)]
enum PtyCall {
    Write(Vec<u8>),
    Resize(ScreenSize),
    Pause(bool),
    Detach,
}

#[derive(Default)]
struct FakePty(Mutex<Vec<PtyCall>>);

impl TerminalPty for FakePty {
    fn write(&self, data: &[u8]) -> CoreResult<()> {
        self.0.lock().unwrap().push(PtyCall::Write(data.to_vec()));
        Ok(())
    }

    fn resize(&self, size: ScreenSize) -> CoreResult<()> {
        self.0.lock().unwrap().push(PtyCall::Resize(size));
        Ok(())
    }

    fn set_paused(&self, paused: bool) {
        self.0.lock().unwrap().push(PtyCall::Pause(paused));
    }

    fn detach(&self) {
        self.0.lock().unwrap().push(PtyCall::Detach);
    }
}

const SIZE: ScreenSize = ScreenSize {
    columns: 40,
    rows: 5,
};

fn open(delivery: &TerminalDelivery, nonce: &str) -> ViewerHandle {
    delivery.open("shell", nonce, SIZE).unwrap()
}

fn ready(delivery: &TerminalDelivery, view: &ViewerHandle) {
    delivery
        .ready("shell", view.subscription().generation)
        .unwrap();
}

fn assert_snapshot(event: &DeliveryEvent, text: &str, sequence: u64) {
    let DeliveryEvent::Snapshot {
        stamp, snapshot, ..
    } = event
    else {
        panic!("expected a snapshot, got {event:?}");
    };
    assert_eq!(stamp.output_seq, sequence);
    assert_eq!(snapshot.text, text);
}

async fn advance(delivery: &TerminalDelivery, millis: u64) {
    tokio::time::advance(Duration::from_millis(millis)).await;
    delivery.poll();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn open_ready_races_output_at_one_cut_without_duplicates() {
    let delivery = TerminalDelivery::new();
    delivery.register_terminal("shell", SIZE, 10, None).unwrap();
    delivery.feed_output("shell", b"before:").unwrap();
    let view = open(&delivery, "browser-1");
    assert_eq!(
        open(&delivery, "browser-1").subscription(),
        view.subscription()
    );
    delivery.feed_output("shell", b"queued/").unwrap();
    assert!(view.drain(10).await.is_empty());

    let barrier = Arc::new(Barrier::new(2));
    let writer = {
        let delivery = delivery.clone();
        let barrier = barrier.clone();
        tokio::spawn(async move {
            barrier.wait().await;
            delivery.feed_output("shell", "界😀/".as_bytes()).unwrap();
        })
    };
    barrier.wait().await;
    ready(&delivery, &view);
    ready(&delivery, &view);
    writer.await.unwrap();
    delivery.feed_output("shell", b"live").unwrap();
    delivery.exit("shell", Some(0), None).unwrap();

    let expected = "queued/界😀/live";
    let mut got = String::new();
    let mut seq = 7;
    let snapshot = view.recv().await.unwrap();
    assert_snapshot(&snapshot, "before:", seq);
    while let Some(event) = view.recv().await {
        match event {
            DeliveryEvent::Data { stamp, data, ack } => {
                seq += utf16_chars(&data) as u64;
                assert_eq!(stamp.output_seq, seq);
                assert_eq!(stamp.epoch, snapshot.stamp().epoch);
                assert_eq!(ack.chars, utf16_chars(&data));
                got.push_str(&data);
            }
            DeliveryEvent::Exit {
                stamp, exit_code, ..
            } => {
                assert_eq!(seq, stamp.output_seq);
                assert_eq!(exit_code, Some(0));
            }
            event => panic!("unexpected event {event:?}"),
        }
    }
    assert_eq!(got, expected);
}

#[tokio::test(start_paused = true)]
async fn overflow_refreshes_one_view_and_keeps_the_other_views_prefix() {
    let delivery = TerminalDelivery::new();
    let pty = Arc::new(FakePty::default());
    delivery
        .register_terminal("shell", SIZE, 0, Some(pty.clone()))
        .unwrap();
    let live = open(&delivery, "live");
    ready(&delivery, &live);
    live.drain(10).await;

    delivery.feed_output("shell", b"base").unwrap();
    let restoring = open(&delivery, "restoring");
    let flood = vec![b'\r'; RESTORE_QUEUE_LIMIT_CHARS - 64];
    delivery.feed_output("shell", &flood).unwrap();
    delivery.feed_output("shell", b"new").unwrap();
    ready(&delivery, &restoring);

    let events = restoring.drain(10).await;
    let [
        DeliveryEvent::ResetEpoch {
            stamp,
            reason: ResetReason::RestoreOverflow,
        },
        snapshot,
    ] = events.as_slice()
    else {
        panic!("expected a new restore cut after overflow");
    };
    assert_eq!(stamp, snapshot.stamp());
    assert_snapshot(snapshot, "newe", (flood.len() + 7) as u64);
    assert_eq!(
        *pty.0.lock().unwrap(),
        [PtyCall::Pause(true), PtyCall::Pause(false)]
    );
    let mut live_text = String::new();
    for event in live.drain(10).await {
        if let DeliveryEvent::Data { data, ack, .. } = event {
            live_text.push_str(&data);
            delivery
                .ack("shell", live.subscription().generation, ack)
                .unwrap();
        }
    }
    assert_eq!(
        live_text.as_bytes(),
        [b"base".as_slice(), &flood, b"new"].concat()
    );
    delivery.feed_output("shell", b"!").unwrap();
    advance(&delivery, 2).await;
    let events = restoring.drain(10).await;
    assert!(
        matches!(events.as_slice(), [DeliveryEvent::Data { stamp, data, .. }]
        if data == "!" && stamp.epoch == snapshot.stamp().epoch)
    );
}

#[tokio::test(start_paused = true)]
async fn expired_capture_is_replaced_and_resize_cwd_and_exit_stay_ordered() {
    let delivery = TerminalDelivery::new();
    let view = open(&delivery, "slow");
    delivery.feed_output("shell", b"older").unwrap();
    advance(&delivery, RESTORE_CAPTURE_TIMEOUT_MS).await;
    delivery.feed_output("shell", b"-new").unwrap();
    ready(&delivery, &view);
    let events = view.drain(10).await;
    assert!(matches!(
        events.as_slice(),
        [
            DeliveryEvent::ResetEpoch {
                reason: ResetReason::RestoreTimeout,
                ..
            },
            DeliveryEvent::Snapshot { .. }
        ]
    ));
    assert_snapshot(&events[1], "older-new", 9);

    delivery
        .feed_output("shell", b"\x1b]7;file:///work%20dir\x07")
        .unwrap();
    delivery
        .resize(
            "shell",
            ScreenSize {
                columns: 24,
                rows: 4,
            },
        )
        .unwrap();
    delivery.exit("shell", Some(7), Some(15)).unwrap();
    let events = view.drain(10).await;
    assert!(matches!(events.as_slice(), [
        DeliveryEvent::Data { .. }, DeliveryEvent::CwdChanged { path, .. },
        DeliveryEvent::Resize { size: ScreenSize { columns: 24, rows: 4 }, .. },
        DeliveryEvent::Exit { exit_code: Some(7), signal: Some(15), .. },
    ] if path == "/work dir"));
    assert!(
        events
            .windows(2)
            .all(|pair| pair[0].stamp().output_seq <= pair[1].stamp().output_seq)
    );
    assert!(view.recv().await.is_none());
}

#[tokio::test(start_paused = true)]
async fn silent_viewer_recovers_without_replaying_a_tail_already_in_its_snapshot() {
    let delivery = TerminalDelivery::new();
    let fast = open(&delivery, "fast");
    let slow = open(&delivery, "slow");
    ready(&delivery, &fast);
    ready(&delivery, &slow);
    fast.drain(10).await;
    slow.drain(10).await;

    delivery.feed_output("shell", b"one").unwrap();
    advance(&delivery, 2).await;
    for (reader, should_ack) in [(&fast, true), (&slow, false)] {
        let events = reader.drain(10).await;
        let [DeliveryEvent::Data { ack, data, .. }] = events.as_slice() else {
            panic!("missing data")
        };
        assert_eq!(data, "one");
        if should_ack {
            delivery
                .ack("shell", reader.subscription().generation, *ack)
                .unwrap();
        }
    }
    advance(&delivery, ACK_SILENCE_MS - 1).await;
    assert_eq!(delivery.stats("shell").unwrap().credit.gapped_viewers, 0);
    advance(&delivery, 1).await;
    assert_eq!(delivery.stats("shell").unwrap().credit.gapped_viewers, 1);
    delivery.feed_output("shell", b"two").unwrap();
    advance(&delivery, 2).await;
    let events = fast.drain(10).await;
    let [DeliveryEvent::Data { ack, data, .. }] = events.as_slice() else {
        panic!("healthy reader stalled")
    };
    assert_eq!(data, "two");
    delivery
        .ack("shell", fast.subscription().generation, *ack)
        .unwrap();
    assert!(slow.drain(10).await.is_empty());

    advance(&delivery, ACK_SILENCE_MS - 2).await;
    // Timer-triggered redraws run off the scheduler so another terminal's
    // work cannot block a healthy reader. Wait for the actual delivery barrier.
    let first = tokio::time::timeout(Duration::from_secs(1), slow.recv())
        .await
        .expect("recovery timed out")
        .expect("reader closed");
    let mut events = vec![first];
    events.extend(slow.drain(10).await);
    let [
        DeliveryEvent::ResetEpoch {
            reason: ResetReason::DataGap,
            ..
        },
        snapshot,
    ] = events.as_slice()
    else {
        panic!("missing silence recovery");
    };
    assert_snapshot(snapshot, "onetwo", 6);
    delivery.feed_output("shell", b"three").unwrap();
    advance(&delivery, 2).await;
    assert!(
        matches!(slow.drain(10).await.as_slice(), [DeliveryEvent::Data { data, .. }] if data == "three")
    );
}

#[tokio::test]
async fn stalled_resume_callback_does_not_park_the_output_timer() {
    struct SlowResume {
        entered: tokio::sync::Notify,
        release: Mutex<std::sync::mpsc::Receiver<()>>,
    }
    impl TerminalPty for SlowResume {
        fn write(&self, _: &[u8]) -> CoreResult<()> {
            Ok(())
        }
        fn resize(&self, _: ScreenSize) -> CoreResult<()> {
            Ok(())
        }
        fn set_paused(&self, paused: bool) {
            if !paused {
                self.entered.notify_one();
                self.release
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
            }
        }
    }
    let delivery = TerminalDelivery::new();
    let (release, rx) = std::sync::mpsc::channel();
    let pty = Arc::new(SlowResume {
        entered: tokio::sync::Notify::new(),
        release: Mutex::new(rx),
    });
    delivery
        .register_terminal("shell", SIZE, 0, Some(pty.clone()))
        .unwrap();
    let slow = open(&delivery, "slow");
    ready(&delivery, &slow);
    let live = delivery.open("other", "live", SIZE).unwrap();
    delivery
        .ready("other", live.subscription().generation)
        .unwrap();
    live.recv().await.unwrap();
    delivery
        .feed_output("shell", &vec![b'\r'; PRODUCER_HIGH_WATER_CHARS + 1])
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), pty.entered.notified())
        .await
        .unwrap();
    delivery.feed_output("other", b"alive").unwrap();
    let event = tokio::time::timeout(Duration::from_secs(2), live.recv()).await;
    release.send(()).unwrap();
    assert!(matches!(event.unwrap(), Some(DeliveryEvent::Data {data, ..}) if data == "alive"));
}

#[tokio::test]
async fn reconnect_rejects_stale_daemon_bytes_and_a_new_core_requests_authority() {
    let delivery = TerminalDelivery::with_instance_id("old-core".into());
    delivery.register_terminal("shell", SIZE, 10, None).unwrap();
    let old = AuthorityVersion {
        generation: 7,
        epoch: 2,
    };
    let replacement = AuthorityVersion {
        generation: 8,
        epoch: 0,
    };
    let mut authority = AuthorityScreen::new(SIZE.columns, SIZE.rows, 10).unwrap();
    authority.feed(b"daemon:");
    let first_pty = Arc::new(FakePty::default());
    assert_eq!(
        delivery.begin_reconnect("shell", old).unwrap(),
        ReconnectAction::RestoreRequired
    );
    delivery
        .restore_authority("shell", old, &authority.snapshot(10), first_pty.clone())
        .unwrap();

    let view = open(&delivery, "desktop");
    ready(&delivery, &view);
    let initial = view.recv().await.unwrap();
    assert_snapshot(&initial, "daemon:", 0);
    delivery.feed_authority("shell", old, b"one").unwrap();
    authority.feed(b"one");
    delivery.daemon_disconnected("shell", old).unwrap();
    assert_eq!(*first_pty.0.lock().unwrap(), [PtyCall::Detach]);
    assert_eq!(
        delivery.begin_reconnect("shell", replacement).unwrap(),
        ReconnectAction::RestoreRequired
    );
    assert_eq!(
        delivery
            .feed_authority("shell", old, b"stale")
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert_eq!(
        delivery
            .authority_exit("shell", old, Some(255), None)
            .unwrap_err()
            .code,
        ErrorCode::Conflict
    );
    assert!(
        delivery
            .feed_authority("shell", replacement, b"early")
            .unwrap_err()
            .retryable
    );

    authority.feed(b"two");
    let snapshot = authority.snapshot(10);
    let pty = Arc::new(FakePty::default());
    delivery
        .restore_authority("shell", replacement, &snapshot, pty.clone())
        .unwrap();
    assert_eq!(
        delivery.begin_reconnect("shell", replacement).unwrap(),
        ReconnectAction::Replay
    );
    let events = view.drain(10).await;
    assert!(matches!(
        events.as_slice(),
        [
            DeliveryEvent::ResetEpoch {
                reason: ResetReason::AuthorityChanged,
                ..
            },
            DeliveryEvent::Snapshot { .. }
        ]
    ));
    assert_snapshot(&events[1], "daemon:onetwo", 3);
    assert!(events[1].stamp().epoch > initial.stamp().epoch);

    let core = TerminalDelivery::with_instance_id("new-core".into());
    assert!(
        core.reconnect_view("shell", "desktop", Some(replacement))
            .err()
            .unwrap()
            .retryable
    );
    core.register_terminal("shell", SIZE, 10, None).unwrap();
    core.begin_reconnect("shell", replacement).unwrap();
    core.restore_authority("shell", replacement, &snapshot, pty)
        .unwrap();
    let view = core
        .reconnect_view("shell", "desktop", Some(replacement))
        .unwrap();
    assert_eq!(view.subscription().core_instance_id, "new-core");
    ready(&core, &view);
    let events = view.drain(10).await;
    assert!(matches!(
        events.first(),
        Some(DeliveryEvent::ResetEpoch {
            reason: ResetReason::Reconnect,
            ..
        })
    ));
    assert_snapshot(&events[1], "daemon:onetwo", 0);
}

async fn rpc(module: &TerminalDeliveryModule, method: &str, params: Value) -> CoreResult<Value> {
    let response = module
        .handle_rpc(RpcRequest {
            id: "request".into(),
            method: method.into(),
            params,
            timeout_ms: None,
        })
        .await;
    assert_eq!(response.id, "request");
    if response.ok {
        Ok(response.result.unwrap())
    } else {
        Err(response.error.unwrap())
    }
}

#[tokio::test(start_paused = true)]
async fn rpc_routes_all_terminal_methods_and_reports_invalid_requests() {
    let module = TerminalDeliveryModule::default();
    let pty = Arc::new(FakePty::default());
    module
        .delivery()
        .register_terminal("shell", SIZE, 3, Some(pty.clone()))
        .unwrap();
    assert_eq!(module.domain_id(), DomainId::TerminalDelivery);
    let subscription = rpc(
        &module,
        "terminal.open",
        json!({ "sessionId": "shell", "viewNonce": "rpc" }),
    )
    .await
    .unwrap();
    assert_eq!(subscription["connectionId"], "shell");
    rpc(&module, "terminal.ready", subscription.clone())
        .await
        .unwrap();
    let events = rpc(&module, "terminal.events", subscription.clone())
        .await
        .unwrap();
    assert_eq!(events[0]["kind"], "snapshot");

    let mut write = subscription.clone();
    write["data"] = json!("Î");
    write["binary"] = json!(true);
    rpc(&module, "terminal.write", write).await.unwrap();
    module
        .delivery()
        .feed_output("shell", "界😀".as_bytes())
        .unwrap();
    advance(module.delivery(), 2).await;
    let events = rpc(&module, "terminal.events", subscription.clone())
        .await
        .unwrap();
    let event = &events[0];
    assert_eq!(event["kind"], "data");
    assert_eq!(event["outputSeq"], 3);
    let mut ack = subscription.clone();
    ack["epoch"] = event["ack"]["epoch"].clone();
    ack["chars"] = event["ack"]["chars"].clone();
    rpc(&module, "terminal.ack", ack).await.unwrap();

    let mut resize = subscription.clone();
    resize["cols"] = json!(60);
    resize["rows"] = json!(10);
    rpc(&module, "terminal.resize", resize.clone())
        .await
        .unwrap();
    let snapshot = rpc(
        &module,
        "terminal.snapshot",
        json!({ "connectionId": "shell" }),
    )
    .await
    .unwrap();
    assert_eq!(snapshot["snapshot"]["size"]["columns"], 60);
    let stats = rpc(
        &module,
        "terminal.stats",
        json!({ "connectionId": "shell" }),
    )
    .await
    .unwrap();
    assert_eq!(stats["inFlightChars"], 0);
    assert_eq!(stats["liveViewers"], 1);

    let reconnect = rpc(&module, "terminal.reconnect", subscription.clone())
        .await
        .unwrap();
    assert_eq!(reconnect["action"], "replay");
    let new = reconnect["subscription"].clone();
    assert_ne!(new["generation"], subscription["generation"]);
    assert_eq!(
        rpc(&module, "terminal.ready", subscription)
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        rpc(&module, "terminal.resize", resize)
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    rpc(&module, "terminal.ready", new.clone()).await.unwrap();
    let events = rpc(&module, "terminal.events", new.clone()).await.unwrap();
    assert_eq!(events[0]["kind"], "resetEpoch");

    let closed = rpc(&module, "terminal.close", new).await.unwrap();
    assert_eq!(closed["closed"], true);
    rpc(
        &module,
        "terminal.close",
        json!({ "connectionId": "shell" }),
    )
    .await
    .unwrap();
    assert_eq!(
        *pty.0.lock().unwrap(),
        [
            PtyCall::Write(vec![0xce]),
            PtyCall::Resize(ScreenSize {
                columns: 60,
                rows: 10
            }),
            PtyCall::Detach
        ]
    );
    assert_eq!(
        rpc(&module, "terminal.badMethod", Value::Null)
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        rpc(
            &module,
            "terminal.open",
            json!({ "connectionId": "bad", "viewNonce": "" })
        )
        .await
        .unwrap_err()
        .code,
        ErrorCode::InvalidArgument
    );
    module.shutdown().await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn authority_reconnect_retries_a_timed_out_capture_at_a_fresh_cut() {
    let delivery = TerminalDelivery::new();
    delivery.register_terminal("shell", SIZE, 10, None).unwrap();
    let version = AuthorityVersion {
        generation: 1,
        epoch: 0,
    };
    let mut attempts = 0;
    let started = tokio::time::Instant::now();
    let action = delivery
        .reconnect_authority("shell", version, || {
            attempts += 1;
            let attempt = attempts;
            async move {
                if attempt == 1 {
                    std::future::pending::<()>().await;
                }
                let mut screen = AuthorityScreen::new(SIZE.columns, SIZE.rows, 10).unwrap();
                screen.feed(b"second cut");
                let pty: Arc<dyn TerminalPty> = Arc::new(FakePty::default());
                Ok((screen.snapshot(10), pty))
            }
        })
        .await
        .unwrap();
    assert_eq!(action, ReconnectAction::RestoreRequired);
    assert_eq!(attempts, 2);
    assert_eq!(
        started.elapsed(),
        Duration::from_millis(RESTORE_CAPTURE_TIMEOUT_MS)
    );
    assert_eq!(
        delivery.snapshot("shell", 10).unwrap().snapshot.text,
        "second cut"
    );
}

#[tokio::test(start_paused = true)]
async fn exit_while_lagging_delivers_a_final_cut_before_exit() {
    let delivery = TerminalDelivery::new();
    let slow = open(&delivery, "slow");
    ready(&delivery, &slow);
    slow.drain(10).await;
    delivery.feed_output("shell", b"first").unwrap();
    advance(&delivery, 2).await;
    let first = slow.drain(10).await;
    let epoch = first[0].stamp().epoch;
    advance(&delivery, ACK_SILENCE_MS).await;
    delivery.feed_output("shell", b"-last").unwrap();
    delivery.exit("shell", Some(0), None).unwrap();
    let events = slow.drain(10).await;
    let [
        DeliveryEvent::ResetEpoch {
            stamp,
            reason: ResetReason::DataGap,
        },
        snapshot,
        DeliveryEvent::Exit { stamp: end, .. },
    ] = events.as_slice()
    else {
        panic!("{events:?}")
    };
    assert!(stamp.epoch > epoch);
    assert_eq!(stamp, end);
    assert_snapshot(snapshot, "first-last", 10);
}
