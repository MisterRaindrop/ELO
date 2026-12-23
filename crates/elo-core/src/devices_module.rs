//! Desktop device controls under the existing Mobile rollout domain.

use std::sync::atomic::{AtomicBool, Ordering};

use elo_core_infra::devices::{
    DeviceCommandRunner, DeviceToolRegistry, SystemDeviceRunner, android, ios_sim,
};
use elo_protocol::{
    domain::DomainId,
    error::{CoreError, CoreResult},
    rpc::{RpcRequest, RpcResponse},
    traits::{CommandOutput, CoreModule},
};
use serde_json::{Value, json};

use crate::BoxFuture;

pub(crate) struct DevicesModule<R = SystemDeviceRunner> {
    runner: R,
    agent_control_enabled: AtomicBool,
}

impl<R: DeviceCommandRunner> DevicesModule<R> {
    pub(crate) fn new(runner: R) -> Self {
        Self {
            runner,
            agent_control_enabled: AtomicBool::new(false),
        }
    }

    async fn dispatch(&self, method: &str, args: Value) -> CoreResult<Value> {
        let text = |key: &str| {
            args[key]
                .as_str()
                .ok_or_else(|| CoreError::invalid_argument(format!("Missing or invalid {key}")))
        };
        let tool = match method {
            "list" => "device_list",
            "screenshot" => "device_screenshot",
            "tap" => "device_tap",
            "swipe" => "device_swipe",
            "type" => "device_type",
            "key" => "device_key",
            "ui-tree" => "device_ui_tree",
            "open" => "device_open",
            "set-appearance" => "device_set_appearance",
            "shutdown" => {
                if text("platform")? != "ios-simulator" {
                    return Err(CoreError::invalid_argument(
                        "Shutdown requires an iOS simulator",
                    ));
                }
                ios_sim::shutdown(&self.runner, text("id")?).await?;
                return Ok(json!({"ok": true}));
            }
            "pair-wireless" => {
                android::pair_wireless(&self.runner, text("hostPort")?, text("pairingCode")?)
                    .await?;
                return Ok(json!({"ok": true}));
            }
            "connect-wireless" => {
                android::connect_wireless(&self.runner, text("hostPort")?).await?;
                return Ok(json!({"ok": true}));
            }
            "agent-control-get" => {
                return Ok(json!({"enabled": self.agent_control_enabled.load(Ordering::Relaxed)}));
            }
            "agent-control-set" => {
                let enabled = args["enabled"]
                    .as_bool()
                    .ok_or_else(|| CoreError::invalid_argument("Expected a boolean enabled"))?;
                self.agent_control_enabled.store(enabled, Ordering::Relaxed);
                return Ok(json!({"enabled": enabled}));
            }
            _ => return Err(CoreError::not_found("Unknown device RPC method")),
        };

        // The router admits only MainWindow for these manual controls. The agent
        // tool registry's default remains disabled for any agent-facing caller.
        DeviceToolRegistry::new(DesktopRunner(&self.runner), true)
            .dispatch(tool, args)
            .await
    }
}

struct DesktopRunner<'a>(&'a dyn DeviceCommandRunner);

impl DeviceCommandRunner for DesktopRunner<'_> {
    fn run<'a, 'b, 'c, 'd, 'e, 'f>(
        &'a self,
        executable: &'b str,
        args: &'c [&'d str],
        stdin: Option<&'e [u8]>,
    ) -> BoxFuture<'f, CoreResult<CommandOutput>>
    where
        'a: 'f,
        'b: 'f,
        'c: 'f,
        'd: 'f,
        'e: 'f,
        Self: 'f,
    {
        self.0.run(executable, args, stdin)
    }
}

impl<R: DeviceCommandRunner> CoreModule for DevicesModule<R> {
    fn domain_id(&self) -> DomainId {
        DomainId::Mobile
    }

    fn handle_rpc<'a, 'f>(&'a self, request: RpcRequest) -> BoxFuture<'f, RpcResponse>
    where
        'a: 'f,
        Self: 'f,
    {
        Box::pin(async move {
            let result = match request.method.strip_prefix("devices.") {
                Some(method) => self.dispatch(method, request.params).await,
                None => Err(CoreError::not_found("Unknown device RPC namespace")),
            };
            let (result, error) = match result {
                Ok(value) => (Some(value), None),
                Err(error) => (None, Some(error)),
            };
            RpcResponse {
                id: request.id,
                ok: error.is_none(),
                result,
                error,
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Clone, Copy)]
    struct FakeRunner;

    impl DeviceCommandRunner for FakeRunner {
        fn run<'a, 'b, 'c, 'd, 'e, 'f>(
            &'a self,
            executable: &'b str,
            args: &'c [&'d str],
            stdin: Option<&'e [u8]>,
        ) -> BoxFuture<'f, CoreResult<CommandOutput>>
        where
            'a: 'f,
            'b: 'f,
            'c: 'f,
            'd: 'f,
            'e: 'f,
            Self: 'f,
        {
            Box::pin(async move {
                assert_eq!(executable, "adb");
                let stdout = match args {
                    ["-s", "emulator-5554", "exec-out", "screencap", "-p"] => {
                        b"\x89PNG\r\n\x1a\n".to_vec()
                    }
                    ["pair", "127.0.0.1:5555"] => {
                        assert_eq!(stdin, Some(b"123456\n".as_slice()));
                        b"Successfully paired to 127.0.0.1:5555".to_vec()
                    }
                    _ => panic!("Unexpected device command {args:?}"),
                };
                Ok(CommandOutput {
                    stdout,
                    stderr: Vec::new(),
                    exit_code: Some(0),
                    timed_out: false,
                })
            })
        }
    }

    #[tokio::test]
    async fn runs_manual_commands_with_agent_control_disabled() {
        let devices = DevicesModule::new(FakeRunner);
        let get = || devices.dispatch("agent-control-get", Value::Null);
        assert_eq!(get().await.unwrap(), json!({"enabled": false}));
        let target = json!({"platform": "android-emulator", "id": "emulator-5554"});
        let screenshot = devices.dispatch("screenshot", target).await.unwrap();
        assert_eq!(
            screenshot,
            json!({"mimeType": "image/png", "encoding": "base64", "data": "iVBORw0KGgo="})
        );
        let pair = json!({"hostPort": "127.0.0.1:5555", "pairingCode": "123456"});
        assert_eq!(
            devices.dispatch("pair-wireless", pair).await.unwrap(),
            json!({"ok": true})
        );
        assert!(
            devices
                .dispatch("agent-control-set", json!({"enabled": "true"}))
                .await
                .is_err()
        );
        assert_eq!(get().await.unwrap(), json!({"enabled": false}));
        devices
            .dispatch("agent-control-set", json!({"enabled": true}))
            .await
            .unwrap();
        assert_eq!(get().await.unwrap(), json!({"enabled": true}));
    }
}
