//! RPC adapter. The core supplies the daemon PTY transport through delivery's
//! registration and attachment methods. RPC clients can pull ordered event
//! batches with `terminal.events`, or the transport can read a ViewerHandle.

use async_trait::async_trait;
use elo_protocol::domain::DomainId;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::rpc::{RpcRequest, RpcResponse};
use elo_protocol::traits::CoreModule;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::delivery::{AuthorityVersion, DeliveryEvent, ReconnectAction, TerminalDelivery};
use crate::scheduler::Ack;
use crate::screen::{MIRROR_SCROLLBACK, ScreenSize};

#[derive(Clone, Default)]
pub struct TerminalDeliveryModule {
    delivery: TerminalDelivery,
}

impl TerminalDeliveryModule {
    pub fn new(delivery: TerminalDelivery) -> Self {
        Self { delivery }
    }

    pub fn delivery(&self) -> &TerminalDelivery {
        &self.delivery
    }

    async fn dispatch(&self, method: &str, value: Value) -> CoreResult<Value> {
        use serde::Deserialize;

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Connection {
            connection_id: String,
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct View {
            connection_id: String,
            generation: u64,
            core_instance_id: Option<String>,
        }

        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct OptionalView {
            connection_id: String,
            generation: Option<u64>,
            core_instance_id: Option<String>,
        }

        match method {
            "terminal.open" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Open {
                    #[serde(alias = "sessionId")]
                    connection_id: String,
                    view_nonce: String,
                    #[serde(alias = "cols", default = "default_columns")]
                    columns: u16,
                    #[serde(default = "default_rows")]
                    rows: u16,
                }
                let input: Open = decode(value)?;
                let size = ScreenSize {
                    columns: input.columns,
                    rows: input.rows,
                };
                let view = self
                    .delivery
                    .open(&input.connection_id, &input.view_nonce, size)?;
                encode(view.subscription())
            }
            "terminal.ready" => {
                let view: View = decode(value)?;
                self.check_instance(view.core_instance_id.as_deref())?;
                self.delivery.ready(&view.connection_id, view.generation)?;
                Ok(json!({ "ready": true }))
            }
            "terminal.ack" => {
                #[derive(Deserialize)]
                struct Acknowledge {
                    #[serde(flatten)]
                    view: View,
                    #[serde(flatten)]
                    ack: Ack,
                }
                let input: Acknowledge = decode(value)?;
                self.check_instance(input.view.core_instance_id.as_deref())?;
                self.delivery
                    .ack(&input.view.connection_id, input.view.generation, input.ack)?;
                Ok(Value::Null)
            }
            "terminal.write" => {
                #[derive(Deserialize)]
                struct Write {
                    #[serde(flatten)]
                    view: OptionalView,
                    data: String,
                    #[serde(default)]
                    binary: bool,
                }
                let input: Write = decode(value)?;
                self.check_instance(input.view.core_instance_id.as_deref())?;
                let bytes = if input.binary {
                    input
                        .data
                        .chars()
                        .map(|ch| {
                            u8::try_from(u32::from(ch)).map_err(|_| {
                                CoreError::invalid_argument(
                                    "Binary terminal input must contain byte values",
                                )
                            })
                        })
                        .collect::<CoreResult<Vec<_>>>()?
                } else {
                    input.data.into_bytes()
                };
                self.delivery.write_from(
                    &input.view.connection_id,
                    input.view.generation,
                    &bytes,
                )?;
                Ok(Value::Null)
            }
            "terminal.resize" => {
                #[derive(Deserialize)]
                struct Resize {
                    #[serde(flatten)]
                    view: OptionalView,
                    #[serde(flatten)]
                    size: ScreenSize,
                }
                let input: Resize = decode(value)?;
                self.check_instance(input.view.core_instance_id.as_deref())?;
                self.delivery.resize_from(
                    &input.view.connection_id,
                    input.view.generation,
                    input.size,
                )?;
                Ok(Value::Null)
            }
            "terminal.close" => {
                let input: OptionalView = decode(value)?;
                self.check_instance(input.core_instance_id.as_deref())?;
                let closed = if let Some(generation) = input.generation {
                    self.delivery.close_view(&input.connection_id, generation)?
                } else {
                    self.delivery.exit(&input.connection_id, None, None)?
                };
                Ok(json!({ "closed": closed }))
            }
            "terminal.snapshot" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Snapshot {
                    #[serde(flatten)]
                    connection: Connection,
                    history_lines: Option<usize>,
                }
                let input: Snapshot = decode(value)?;
                encode(self.delivery.snapshot(
                    &input.connection.connection_id,
                    input.history_lines.unwrap_or(MIRROR_SCROLLBACK),
                )?)
            }
            "terminal.reconnect" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Reconnect {
                    connection_id: String,
                    view_nonce: String,
                    authority: Option<AuthorityVersion>,
                }
                let input: Reconnect = decode(value)?;
                match self.delivery.reconnect_view(
                    &input.connection_id,
                    &input.view_nonce,
                    input.authority,
                ) {
                    Ok(view) => Ok(
                        json!({ "action": ReconnectAction::Replay, "subscription": view.subscription() }),
                    ),
                    Err(error) if error.retryable && error.code == ErrorCode::Unavailable => {
                        Ok(json!({
                            "action": ReconnectAction::RestoreRequired,
                            "coreInstanceId": self.delivery.core_instance_id(),
                        }))
                    }
                    Err(error) => Err(error),
                }
            }
            "terminal.stats" => {
                let input: Connection = decode(value)?;
                encode(self.delivery.stats(&input.connection_id)?)
            }
            "terminal.events" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Events {
                    #[serde(flatten)]
                    view: View,
                    max_events: Option<usize>,
                }
                let input: Events = decode(value)?;
                self.check_instance(input.view.core_instance_id.as_deref())?;
                let view = self
                    .delivery
                    .viewer(&input.view.connection_id, input.view.generation)?;
                let events = view
                    .drain(input.max_events.unwrap_or(128).clamp(1, 1024))
                    .await;
                events
                    .into_iter()
                    .map(encode_event)
                    .collect::<CoreResult<Vec<_>>>()
                    .map(Value::Array)
            }
            _ => Err(CoreError::not_found("Unknown terminal RPC method")),
        }
    }

    fn check_instance(&self, instance: Option<&str>) -> CoreResult<()> {
        if instance.is_some_and(|instance| instance != self.delivery.core_instance_id()) {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "Stale terminal core instance",
            ));
        }
        Ok(())
    }
}

fn default_columns() -> u16 {
    ScreenSize::default().columns
}

fn default_rows() -> u16 {
    ScreenSize::default().rows
}

fn decode<T: DeserializeOwned>(value: Value) -> CoreResult<T> {
    serde_json::from_value(value).map_err(|error| {
        CoreError::invalid_argument(format!("Invalid terminal RPC parameters: {error}"))
    })
}

fn encode(value: impl Serialize) -> CoreResult<Value> {
    serde_json::to_value(value)
        .map_err(|_| CoreError::internal("Could not encode terminal RPC response"))
}

fn encode_event(mut event: DeliveryEvent) -> CoreResult<Value> {
    // Serde defines the envelope. Move the already-owned PTY string into the
    // resulting JSON value instead of serializing it into a second allocation.
    let DeliveryEvent::Data { data, .. } = &mut event else {
        return encode(event);
    };
    let data = std::mem::take(data);
    let mut value = encode(event)?;
    value["data"] = Value::String(data);
    Ok(value)
}

#[async_trait]
impl CoreModule for TerminalDeliveryModule {
    fn domain_id(&self) -> DomainId {
        DomainId::TerminalDelivery
    }

    async fn handle_rpc(&self, request: RpcRequest) -> RpcResponse {
        let id = request.id;
        match self.dispatch(&request.method, request.params).await {
            Ok(result) => RpcResponse {
                id,
                ok: true,
                result: Some(result),
                error: None,
            },
            Err(error) => RpcResponse {
                id,
                ok: false,
                result: None,
                error: Some(error),
            },
        }
    }

    async fn shutdown(&self) -> CoreResult<()> {
        self.delivery.shutdown();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::delivery::FrameStamp;

    #[test]
    fn data_rpc_encoding_preserves_the_envelope_and_moves_the_payload() {
        let data = "界😀".repeat(2048);
        let allocation = data.as_ptr();
        let event = DeliveryEvent::Data {
            stamp: FrameStamp {
                epoch: 7,
                output_seq: 6144,
            },
            data,
            ack: Ack {
                epoch: 7,
                chars: 6144,
            },
        };
        let expected = encode(&event).unwrap();
        let encoded = encode_event(event).unwrap();
        assert_eq!(encoded, expected);
        assert_eq!(encoded["data"].as_str().unwrap().as_ptr(), allocation);
    }
}
