use std::sync::Arc;

use elo_core_infra::SnapshotCoordinator;
use serde_json::json;
use tokio::sync::broadcast::error::TryRecvError;

#[tokio::test]
async fn timestamps_advance_the_full_stream_and_deduplicate_business_publications() {
    let coordinator = SnapshotCoordinator::new(json!({
        "tasks": [], "hosts": [{"id": "test", "lastSyncedAt": 1, "sessions": []}], "locale": "en"
    }))
    .unwrap();
    let mut full = coordinator.subscribe();
    let mut business = coordinator.subscribe_business();
    let mut latest = coordinator.watch();
    let mut latest_business = coordinator.watch_business();
    assert_eq!(latest.borrow().revision, 0);

    let first = coordinator
        .update(|payload| payload["hosts"][0]["lastSyncedAt"] = json!(2))
        .unwrap();
    assert!(first.generated_at_ms > 0);
    assert_eq!(full.recv().await.unwrap().revision, 1);
    assert!(matches!(business.try_recv(), Err(TryRecvError::Empty)));
    assert!(!latest_business.has_changed().unwrap());
    assert_eq!(latest.borrow_and_update().revision, 1);

    coordinator
        .update(|payload| payload["hosts"][0]["sessions"] = json!([{"lastSyncedAt": 4}]))
        .unwrap();
    assert_eq!(full.recv().await.unwrap().revision, 2);
    assert_eq!(business.recv().await.unwrap().revision, 2);
    assert_eq!(latest_business.borrow_and_update().revision, 2);

    coordinator
        .update(|payload| payload["hosts"][0]["sessions"][0]["lastSyncedAt"] = json!(5))
        .unwrap();
    assert_eq!(business.recv().await.unwrap().revision, 3);
    assert_eq!(latest.borrow().revision, 3);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_publishers_preserve_revision_order_and_do_not_lose_changes() {
    let coordinator = Arc::new(SnapshotCoordinator::with_capacity(0_u64, 128).unwrap());
    let mut revisions = coordinator.subscribe();
    let mut workers = tokio::task::JoinSet::new();
    for _ in 0..64 {
        let coordinator = Arc::clone(&coordinator);
        workers.spawn(async move { coordinator.update(|value| *value += 1).unwrap() });
    }
    while let Some(task) = workers.join_next().await {
        task.unwrap();
    }
    for revision in 1..=64 {
        let snapshot = revisions.try_recv().unwrap();
        assert_eq!((snapshot.revision, snapshot.payload), (revision, revision));
    }
    assert_eq!(coordinator.revision(), 64);
    assert_eq!(coordinator.current().unwrap().payload, 64);
}

#[test]
fn stale_probe_cannot_replace_a_newer_result_or_resurrect_a_removed_host() {
    let coordinator = SnapshotCoordinator::new(json!({"a": "offline", "b": "offline"})).unwrap();
    let stale_a = coordinator.begin_host_sync("a").unwrap();
    let current_a = coordinator.begin_host_sync("a").unwrap();
    let current_b = coordinator.begin_host_sync("b").unwrap();
    assert!(
        coordinator
            .complete_host_sync(stale_a, |_| panic!("stale result"))
            .unwrap()
            .is_none()
    );
    coordinator
        .update_host("a", |payload| {
            payload.as_object_mut().unwrap().remove("a");
        })
        .unwrap();
    assert!(
        coordinator
            .complete_host_sync(current_a, |_| panic!("removed host"))
            .unwrap()
            .is_none()
    );
    let latest = coordinator
        .complete_host_sync(current_b, |payload| payload["b"] = json!("online"))
        .unwrap()
        .unwrap();
    assert_eq!(latest.revision, 2);
    assert_eq!(latest.payload, json!({"b": "online"}));
}

#[test]
fn lagging_broadcast_receivers_can_recover_with_the_latest_watch_value() {
    let coordinator = SnapshotCoordinator::with_capacity("initial", 1).unwrap();
    let mut events = coordinator.subscribe();
    let watch = coordinator.watch();
    coordinator.replace("older").unwrap();
    coordinator.replace("newest").unwrap();
    assert!(matches!(events.try_recv(), Err(TryRecvError::Lagged(1))));
    assert_eq!(watch.borrow().revision, 2);
    assert_eq!(events.try_recv().unwrap().payload, "newest");
}
