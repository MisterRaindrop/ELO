use std::collections::BTreeSet;
use std::ops::Deref;
use std::sync::{Arc, Mutex};

use elo_protocol::domain::DomainId;
use elo_protocol::error::CoreResult;
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use elo_terminal_delivery::{
    ScreenSize, TerminalDelivery, TerminalDeliveryModule, TerminalPty, ViewerHandle,
};

use crate::BoxFuture;

/// Tracks connection IDs at the core's registration and RPC boundaries.
#[derive(Clone)]
pub struct CoreTerminals {
    delivery: TerminalDelivery,
    ids: Arc<Mutex<BTreeSet<String>>>,
}

impl CoreTerminals {
    pub(crate) fn new(instance_id: &str) -> Self {
        Self {
            delivery: TerminalDelivery::with_instance_id(instance_id.to_owned()),
            ids: Arc::default(),
        }
    }

    pub fn register_terminal(
        &self,
        id: &str,
        size: ScreenSize,
        scrollback: usize,
        pty: Option<Arc<dyn TerminalPty>>,
    ) -> CoreResult<()> {
        self.delivery.register_terminal(id, size, scrollback, pty)?;
        self.track(id);
        Ok(())
    }

    pub fn open(&self, id: &str, nonce: &str, size: ScreenSize) -> CoreResult<ViewerHandle> {
        let view = self.delivery.open(id, nonce, size)?;
        self.track(id);
        Ok(view)
    }

    fn track(&self, id: &str) {
        self.ids.lock().unwrap().insert(id.to_owned());
    }

    pub(crate) fn active_ids(&self) -> Vec<String> {
        let mut ids = self.ids.lock().unwrap();
        ids.retain(|id| self.delivery.stats(id).is_ok_and(|stats| !stats.exited));
        ids.iter().cloned().collect()
    }
}

impl Deref for CoreTerminals {
    type Target = TerminalDelivery;

    fn deref(&self) -> &Self::Target {
        &self.delivery
    }
}

pub(crate) struct CoreTerminalModule {
    delivery: TerminalDeliveryModule,
    terminals: CoreTerminals,
}

impl CoreTerminalModule {
    pub(crate) fn new(terminals: CoreTerminals) -> Self {
        Self {
            delivery: TerminalDeliveryModule::new(terminals.delivery.clone()),
            terminals,
        }
    }
}

impl CoreModule for CoreTerminalModule {
    fn domain_id(&self) -> DomainId {
        self.delivery.domain_id()
    }

    fn handle_rpc<'a, 'f>(&'a self, request: RpcRequest) -> BoxFuture<'f, RpcResponse>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let open = request.method == "terminal.open";
            let reply = self.delivery.handle_rpc(request).await;
            if open
                && let Some(id) = reply
                    .result
                    .as_ref()
                    .and_then(|r| r["connectionId"].as_str())
            {
                self.terminals.track(id);
            }
            reply
        })
    }

    fn shutdown<'a, 'f>(&'a self) -> BoxFuture<'f, CoreResult<()>>
    where
        'a: 'f,
        Self: 'f,
    {
        self.delivery.shutdown()
    }
}
