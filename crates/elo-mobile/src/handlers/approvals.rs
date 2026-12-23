use std::future::Future;
use std::sync::Mutex;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult};
use serde_json::{Map, Value, json};
use tokio::sync::oneshot;
use uuid::Uuid;

const MAX_PENDING: usize = 10;

pub struct MobileApprovals {
    timeout: Duration,
    on_pending: Option<Box<dyn Fn() + Send + Sync>>,
    pending: Mutex<Vec<Pending>>,
}

struct Pending {
    id: Uuid,
    request: Map<String, Value>,
    answer: oneshot::Sender<bool>,
}

impl Default for MobileApprovals {
    fn default() -> Self {
        Self::new(Duration::from_secs(5 * 60))
    }
}

impl MobileApprovals {
    pub fn new(timeout: Duration) -> Self {
        Self {
            timeout,
            on_pending: None,
            pending: Mutex::new(Vec::new()),
        }
    }

    /// Invoked only after a card was accepted, outside the queue lock. No
    /// request data crosses this boundary.
    pub fn with_pending_hook(mut self, hook: impl Fn() + Send + Sync + 'static) -> Self {
        self.on_pending = Some(Box::new(hook));
        self
    }

    pub fn list(&self) -> Value {
        Value::Array(
            self.pending
                .lock()
                .unwrap()
                .iter()
                .map(|item| {
                    let mut request = item.request.clone();
                    request.insert("id".to_owned(), item.id.to_string().into());
                    Value::Object(request)
                })
                .collect(),
        )
    }

    pub fn resolve(&self, input: &Value) -> CoreResult<Value> {
        let id = input["id"]
            .as_str()
            .and_then(|id| Uuid::parse_str(id).ok())
            .ok_or_else(|| CoreError::invalid_argument("invalid approval ID"))?;
        let allowed = input["allowed"]
            .as_bool()
            .ok_or_else(|| CoreError::invalid_argument("invalid approval decision"))?;
        if !self.finish(id, allowed) {
            return Err(CoreError::not_found("approval already resolved or expired"));
        }
        Ok(json!({"resolved":true}))
    }

    /// The phone, desktop or timeout can resolve a prompt once. Dropping the
    /// requesting future cancels the desktop prompt and removes it from mobile.
    pub async fn request(
        &self,
        request: Map<String, Value>,
        desktop: impl Future<Output = bool>,
    ) -> bool {
        let id = Uuid::new_v4();
        let (answer, mut decision) = oneshot::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.len() >= MAX_PENDING {
                return false;
            }
            pending.push(Pending {
                id,
                request,
                answer,
            });
        }
        let _guard = PendingGuard {
            approvals: self,
            id,
        };
        if let Some(notify) = &self.on_pending {
            notify();
        }
        tokio::select! {
            result = &mut decision => return result.unwrap_or(false),
            allowed = desktop => { self.finish(id, allowed); },
            _ = tokio::time::sleep(self.timeout) => { self.finish(id, false); },
        }
        decision.await.unwrap_or(false)
    }

    pub fn close(&self) {
        for item in self.pending.lock().unwrap().drain(..) {
            let _ = item.answer.send(false);
        }
    }

    fn finish(&self, id: Uuid, allowed: bool) -> bool {
        let mut pending = self.pending.lock().unwrap();
        let Some(index) = pending.iter().position(|item| item.id == id) else {
            return false;
        };
        let item = pending.remove(index);
        let _ = item.answer.send(allowed);
        true
    }
}

struct PendingGuard<'a> {
    approvals: &'a MobileApprovals,
    id: Uuid,
}

impl Drop for PendingGuard<'_> {
    fn drop(&mut self) {
        self.approvals.finish(self.id, false);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn phone_and_desktop_share_one_decision() {
        let approvals = MobileApprovals::default();
        let mut pending = Box::pin(approvals.request(Map::new(), std::future::pending()));
        tokio::select! {
            _ = &mut pending => panic!("approval completed before resolving"),
            _ = tokio::task::yield_now() => {},
        }
        let id = approvals.list()[0]["id"].clone();
        let answer = json!({"id":id,"allowed":true});
        assert_eq!(approvals.resolve(&answer).unwrap()["resolved"], true);
        assert!(approvals.resolve(&answer).is_err());
        assert!(pending.await);
        assert_eq!(approvals.list(), json!([]));
        assert!(
            approvals
                .request(Map::new(), std::future::ready(true))
                .await
        );
    }
}
