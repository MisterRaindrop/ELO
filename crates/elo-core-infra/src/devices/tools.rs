use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{DeviceCommandRunner, DevicePlatform, SystemDeviceRunner, android, ios_sim};

/// JSON dispatcher for agent device tools. Its enablement must come from host
/// configuration, outside the arguments provided by an agent.
pub struct DeviceToolRegistry<R = SystemDeviceRunner> {
    runner: R,
    agent_control_enabled: bool,
}

impl Default for DeviceToolRegistry {
    fn default() -> Self {
        Self::new(SystemDeviceRunner, false)
    }
}

impl<R: DeviceCommandRunner> DeviceToolRegistry<R> {
    pub fn new(runner: R, agent_control_enabled: bool) -> Self {
        Self {
            runner,
            agent_control_enabled,
        }
    }

    /// Targeted tools take a top-level id and platform matching device_list.
    /// device_open accepts a URL on either platform, or boots iOS without a URL.
    pub async fn dispatch(&self, tool: &str, args: Value) -> CoreResult<Value> {
        if !self.agent_control_enabled {
            return Err(CoreError::forbidden("Agent device control is disabled"));
        }

        let args = if args.is_null() { json!({}) } else { args };
        let request: DeviceTool = serde_json::from_value(json!({"tool": tool, "args": args}))
            .map_err(|error| {
                CoreError::invalid_argument(format!("Invalid device tool request: {error}"))
            })?;

        use DeviceTool::*;
        let runner = &self.runner;
        match request {
            DeviceList(_) => return self.list().await,
            DeviceOpen(request) => match (request.target.is_ios()?, request.url) {
                (true, Some(url)) => ios_sim::open_url(runner, &request.target.id, &url).await?,
                (true, None) => ios_sim::boot(runner, &request.target.id).await?,
                (false, Some(url)) => android::open_url(runner, &request.target.id, &url).await?,
                (false, None) => {
                    return Err(CoreError::invalid_argument(
                        "Android device_open requires a URL",
                    ));
                }
            },
            DeviceScreenshot(target) => {
                let png = if target.is_ios()? {
                    ios_sim::screenshot_png(runner, &target.id).await?
                } else {
                    android::screenshot_png(runner, &target.id).await?
                };
                return Ok(
                    json!({ "mimeType": "image/png", "encoding": "base64", "data": encode_base64(&png) }),
                );
            }
            DeviceTap(request) => {
                android::tap(runner, request.target.android_id()?, request.x, request.y).await?;
            }
            DeviceSwipe(request) => {
                android::swipe(
                    runner,
                    request.target.android_id()?,
                    request.x1,
                    request.y1,
                    request.x2,
                    request.y2,
                    request.duration_ms,
                )
                .await?;
            }
            DeviceType(request) => {
                android::type_text(runner, request.target.android_id()?, &request.text).await?;
            }
            DeviceKey(request) => {
                android::keyevent(runner, request.target.android_id()?, &request.key).await?;
            }
            DeviceUiTree(target) => {
                let xml = android::ui_tree(runner, target.android_id()?).await?;
                return Ok(json!({ "xml": xml }));
            }
            DeviceSetAppearance(request) => {
                if request.target.is_ios()? {
                    ios_sim::set_appearance(runner, &request.target.id, request.dark).await?;
                } else {
                    android::set_dark_mode(runner, &request.target.id, request.dark).await?;
                }
            }
        }
        Ok(json!({ "ok": true }))
    }

    async fn list(&self) -> CoreResult<Value> {
        let (ios, android) = tokio::join!(
            ios_sim::list_ios_simulators(&self.runner),
            android::list_android_devices(&self.runner),
        );
        let mut devices = Vec::new();
        let mut errors = Vec::new();
        for (backend, result) in [("simctl", ios), ("adb", android)] {
            match result {
                Ok(mut listed) => devices.append(&mut listed),
                Err(error) => errors.push(json!({ "backend": backend, "error": error })),
            }
        }
        if errors.is_empty() {
            Ok(json!({ "devices": devices }))
        } else {
            Ok(json!({ "devices": devices, "errors": errors }))
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "tool", content = "args", rename_all = "snake_case")]
enum DeviceTool {
    DeviceList(EmptyArgs),
    DeviceOpen(OpenArgs),
    DeviceScreenshot(Target),
    DeviceTap(TapArgs),
    DeviceSwipe(SwipeArgs),
    DeviceType(TypeArgs),
    DeviceKey(KeyArgs),
    DeviceUiTree(Target),
    DeviceSetAppearance(AppearanceArgs),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EmptyArgs {}

#[derive(Deserialize)]
struct Target {
    id: String,
    platform: DevicePlatform,
}

impl Target {
    fn is_ios(&self) -> CoreResult<bool> {
        if self.platform == DevicePlatform::IosSimulator {
            return Ok(true);
        }
        let is_emulator = self.id.starts_with("emulator-");
        if is_emulator != (self.platform == DevicePlatform::AndroidEmulator) {
            return Err(CoreError::invalid_argument(
                "ADB serial does not match the Android platform",
            ));
        }
        Ok(false)
    }

    fn android_id(&self) -> CoreResult<&str> {
        if self.is_ios()? {
            Err(CoreError::new(
                ErrorCode::Unavailable,
                "This device tool is available only on Android",
            ))
        } else {
            Ok(&self.id)
        }
    }
}

#[derive(Deserialize)]
struct OpenArgs {
    #[serde(flatten)]
    target: Target,
    url: Option<String>,
}

#[derive(Deserialize)]
struct TapArgs {
    #[serde(flatten)]
    target: Target,
    x: u32,
    y: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwipeArgs {
    #[serde(flatten)]
    target: Target,
    x1: u32,
    y1: u32,
    x2: u32,
    y2: u32,
    duration_ms: u32,
}

#[derive(Deserialize)]
struct TypeArgs {
    #[serde(flatten)]
    target: Target,
    text: String,
}

#[derive(Deserialize)]
struct KeyArgs {
    #[serde(flatten)]
    target: Target,
    key: String,
}

#[derive(Deserialize)]
struct AppearanceArgs {
    #[serde(flatten)]
    target: Target,
    dark: bool,
}

fn encode_base64(bytes: &[u8]) -> String {
    const CHARACTERS: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);
        encoded.push(CHARACTERS[(first >> 2) as usize] as char);
        encoded.push(CHARACTERS[(((first & 3) << 4) | (second >> 4)) as usize] as char);
        encoded.push(if chunk.len() >= 2 {
            CHARACTERS[(((second & 15) << 2) | (third >> 6)) as usize] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() == 3 {
            CHARACTERS[(third & 63) as usize] as char
        } else {
            '='
        });
    }
    encoded
}
