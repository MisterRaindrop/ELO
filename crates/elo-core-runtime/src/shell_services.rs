//! ShellServices v1 uses one registered MainWindow peer for every reverse call.

use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::ShellServicesApi;
use serde_json::{Value, json};

use crate::endpoint::RpcPeer;
use crate::router::{DEFAULT_TIMEOUT_MS, timeout_error};

pub const SHELL_SERVICES_VERSION: u32 = 1;
pub const UI_OFFLINE: &str = "ui_offline";
pub const SHOW_NOTIFICATION: &str = "shell-services.v1.show-notification";
pub const SET_BADGE: &str = "shell-services.v1.set-badge";
pub const PUSH_PANEL_EVENT: &str = "shell-services.v1.push-panel-event";
pub const REQUEST_UI_BROWSER_ACTION: &str = "shell-services.v1.request-ui-browser-action";
pub const PLUGIN_HOST_CALL: &str = "shell-services.v1.plugin-host-call";

struct Responder {
    id: uuid::Uuid,
    peer: RpcPeer,
}

#[derive(Clone, Default)]
pub struct ShellServicesClient {
    responder: Arc<Mutex<Option<Responder>>>,
}

pub(crate) struct Registration {
    client: ShellServicesClient,
    id: uuid::Uuid,
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut slot = self
            .client
            .responder
            .lock()
            .expect("shell responder lock poisoned");
        if slot
            .as_ref()
            .is_some_and(|responder| responder.id == self.id)
        {
            *slot = None;
        }
    }
}

impl ShellServicesClient {
    pub(crate) fn register(&self, version: u32, peer: RpcPeer) -> CoreResult<Registration> {
        if version != SHELL_SERVICES_VERSION {
            return Err(CoreError::new(
                ErrorCode::ProtocolError,
                "unsupported ShellServices version",
            ));
        }
        let mut slot = self
            .responder
            .lock()
            .expect("shell responder lock poisoned");
        if slot
            .as_ref()
            .is_some_and(|responder| !responder.peer.is_closed())
        {
            return Err(CoreError::retryable(
                ErrorCode::Conflict,
                "a ShellServices responder is already registered",
            ));
        }
        let id = uuid::Uuid::new_v4();
        *slot = Some(Responder { id, peer });
        Ok(Registration {
            client: self.clone(),
            id,
        })
    }

    async fn call(&self, method: &str, params: Value, timeout_ms: u32) -> CoreResult<Value> {
        let peer = self
            .responder
            .lock()
            .expect("shell responder lock poisoned")
            .as_ref()
            .map(|responder| responder.peer.clone())
            .ok_or_else(offline)?;
        // A failed browser action cannot be replayed on another shell. The previous
        // responder could already have completed the action before losing its pipe.
        peer.call(method, params, timeout_ms)
            .await
            .map_err(|error| match error.code {
                ErrorCode::Timeout => timeout_error(),
                ErrorCode::Unavailable if peer.is_closed() || error.message == UI_OFFLINE => {
                    offline()
                }
                _ => error,
            })
    }
}

fn offline() -> CoreError {
    CoreError::retryable(ErrorCode::Unavailable, UI_OFFLINE)
}

#[async_trait]
impl ShellServicesApi for ShellServicesClient {
    async fn show_notification(&self, title: &str, body: Option<&str>) -> CoreResult<()> {
        self.call(
            SHOW_NOTIFICATION,
            json!({ "title": title, "body": body }),
            DEFAULT_TIMEOUT_MS,
        )
        .await
        .map(drop)
    }

    async fn set_badge(&self, scope: &str, count: u32) -> CoreResult<()> {
        self.call(
            SET_BADGE,
            json!({ "scope": scope, "count": count }),
            DEFAULT_TIMEOUT_MS,
        )
        .await
        .map(drop)
    }

    async fn push_panel_event(
        &self,
        plugin_key: &str,
        event: &str,
        payload: Value,
    ) -> CoreResult<()> {
        self.call(
            PUSH_PANEL_EVENT,
            json!({ "pluginKey": plugin_key, "event": event, "payload": payload }),
            DEFAULT_TIMEOUT_MS,
        )
        .await
        .map(drop)
    }

    async fn request_ui_browser_action(
        &self,
        action: &str,
        params: Value,
        timeout_ms: u32,
    ) -> CoreResult<Value> {
        self.call(
            REQUEST_UI_BROWSER_ACTION,
            json!({ "action": action, "params": params }),
            timeout_ms,
        )
        .await
    }

    async fn plugin_host_call(
        &self,
        plugin_key: &str,
        method: &str,
        params: Value,
        timeout_ms: u32,
    ) -> CoreResult<Value> {
        self.call(
            PLUGIN_HOST_CALL,
            json!({ "pluginKey": plugin_key, "method": method, "params": params }),
            timeout_ms,
        )
        .await
    }
}
