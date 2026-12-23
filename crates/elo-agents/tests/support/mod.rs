use std::time::Duration;

use elo_agents::harness::Harness;
use elo_agents::model::{ApprovalRequest, Turn, TurnStatus};

pub async fn wait_until<T>(mut find: impl FnMut() -> Option<T>) -> T {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Some(value) = find() {
                return value;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("expected event before deadline")
}

pub async fn finished(harness: &Harness, id: &str) -> Turn {
    wait_until(|| {
        let turn = harness.turn(id).unwrap();
        (turn.status != TurnStatus::Running).then_some(turn)
    })
    .await
}

#[allow(dead_code)]
pub async fn pending(harness: &Harness, id: &str) -> ApprovalRequest {
    wait_until(|| harness.pending_approvals(Some(id)).into_iter().next()).await
}
