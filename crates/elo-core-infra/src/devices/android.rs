use elo_protocol::error::{CoreError, CoreResult, ErrorCode};

use super::{
    DeviceCommandRunner, DeviceInfo, DevicePlatform, DeviceState, check_png, run_checked,
    split_host_port, validate_web_url,
};
use crate::runner::serialize_remote_argv;

pub async fn list_android_devices(runner: &dyn DeviceCommandRunner) -> CoreResult<Vec<DeviceInfo>> {
    let output = run_checked(runner, "adb", &["devices", "-l"], None).await?;
    let mut devices = parse_adb_devices(&String::from_utf8_lossy(&output));
    for device in &mut devices {
        if device.state == DeviceState::Booted {
            let (version, model) = tokio::join!(
                getprop(runner, &device.id, "ro.build.version.release"),
                getprop(runner, &device.id, "ro.product.model"),
            );
            device.os_version = version;
            if let Some(model) = model {
                device.name.clone_from(&model);
                device.model = Some(model);
            }
        }
    }
    Ok(devices)
}

fn parse_adb_devices(output: &str) -> Vec<DeviceInfo> {
    output
        .lines()
        .filter_map(|line| {
            let mut fields = line.split_whitespace();
            let id = fields.next()?;
            let state = match fields.next()? {
                "device" => DeviceState::Booted,
                "unauthorized" | "authorizing" => DeviceState::Unauthorized,
                "no" if fields.next() == Some("permissions") => DeviceState::Unauthorized,
                "offline" | "bootloader" | "recovery" | "sideload" | "rescue" | "connecting" => {
                    DeviceState::Offline
                }
                _ => return None,
            };
            // Some Linux ADB versions hide the serial when USB access is denied.
            let redacted_serial = state == DeviceState::Unauthorized && id == "????????????";
            if !valid_serial(id) && !redacted_serial {
                return None;
            }
            let model = fields
                .find_map(|field| {
                    field
                        .strip_prefix("model:")
                        .filter(|model| !model.is_empty())
                })
                .map(|model| model.replace('_', " "));
            let (platform, is_physical) = if id.starts_with("emulator-") {
                (DevicePlatform::AndroidEmulator, false)
            } else {
                (DevicePlatform::AndroidPhysical, true)
            };
            Some(DeviceInfo {
                id: id.into(),
                name: model.clone().unwrap_or_else(|| id.into()),
                platform,
                state,
                os_version: None,
                model,
                is_physical,
            })
        })
        .collect()
}

async fn getprop(runner: &dyn DeviceCommandRunner, id: &str, property: &str) -> Option<String> {
    let output = adb_device(runner, id, &["shell", "getprop", property])
        .await
        .ok()?;
    let text = String::from_utf8(output).ok()?;
    let property = text.trim();
    (!property.is_empty()).then(|| property.to_owned())
}

fn valid_serial(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('-')
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_.:[]%".contains(&byte))
}

async fn adb_device(
    runner: &dyn DeviceCommandRunner,
    id: &str,
    args: &[&str],
) -> CoreResult<Vec<u8>> {
    if !valid_serial(id) {
        return Err(CoreError::invalid_argument("Invalid ADB device serial"));
    }
    let mut argv = vec!["-s", id];
    argv.extend_from_slice(args);
    run_checked(runner, "adb", &argv, None).await
}

pub async fn pair_wireless(
    runner: &dyn DeviceCommandRunner,
    host_port: &str,
    pairing_code: &str,
) -> CoreResult<()> {
    validate_endpoint(host_port)?;
    if pairing_code.len() != 6 || !pairing_code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(CoreError::invalid_argument(
            "Pairing code must contain six digits",
        ));
    }
    let input = format!("{pairing_code}\n");
    let output = run_checked(runner, "adb", &["pair", host_port], Some(input.as_bytes())).await?;
    // ADB can report a rejected pairing in stdout with a zero exit status.
    let text = String::from_utf8_lossy(&output);
    let text = text
        .trim()
        .strip_prefix("Enter pairing code:")
        .unwrap_or(text.trim());
    if !text.trim_start().starts_with("Successfully paired to ") {
        return Err(CoreError::new(
            ErrorCode::IoError,
            "ADB did not pair with the device",
        ));
    }
    Ok(())
}

pub async fn connect_wireless(runner: &dyn DeviceCommandRunner, host_port: &str) -> CoreResult<()> {
    validate_endpoint(host_port)?;
    let output = run_checked(runner, "adb", &["connect", host_port], None).await?;
    let text = String::from_utf8_lossy(&output);
    if !text.trim().starts_with("connected to ")
        && !text.trim().starts_with("already connected to ")
    {
        let detail: String = text.trim().chars().take(512).collect();
        return Err(CoreError::new(
            ErrorCode::IoError,
            format!("ADB connect failed: {detail}"),
        ));
    }
    Ok(())
}

fn validate_endpoint(host_port: &str) -> CoreResult<()> {
    split_host_port(host_port)
        .map(|_| ())
        .ok_or_else(|| CoreError::invalid_argument("Expected a valid ADB host:port"))
}

pub async fn tap(runner: &dyn DeviceCommandRunner, id: &str, x: u32, y: u32) -> CoreResult<()> {
    adb_device(
        runner,
        id,
        &["shell", "input", "tap", &x.to_string(), &y.to_string()],
    )
    .await?;
    Ok(())
}

pub async fn swipe(
    runner: &dyn DeviceCommandRunner,
    id: &str,
    x1: u32,
    y1: u32,
    x2: u32,
    y2: u32,
    duration_ms: u32,
) -> CoreResult<()> {
    if [x1, y1, x2, y2, duration_ms]
        .iter()
        .any(|value| *value > i32::MAX as u32)
    {
        return Err(CoreError::invalid_argument(
            "ADB swipe arguments are out of range",
        ));
    }
    adb_device(
        runner,
        id,
        &[
            "shell",
            "input",
            "swipe",
            &x1.to_string(),
            &y1.to_string(),
            &x2.to_string(),
            &y2.to_string(),
            &duration_ms.to_string(),
        ],
    )
    .await?;
    Ok(())
}

pub async fn type_text(runner: &dyn DeviceCommandRunner, id: &str, text: &str) -> CoreResult<()> {
    if text.is_empty() || text.chars().any(char::is_control) {
        return Err(CoreError::invalid_argument(
            "ADB text must be nonempty and contain no control characters",
        ));
    }
    // Android's input command turns literal %s into a space. Split these
    // sequences between calls so they reach the keyboard as typed.
    let mut start = 0;
    for (index, _) in text.match_indices("%s") {
        type_text_chunk(runner, id, &text[start..index + 1]).await?;
        start = index + 1;
    }
    type_text_chunk(runner, id, &text[start..]).await
}

async fn type_text_chunk(runner: &dyn DeviceCommandRunner, id: &str, text: &str) -> CoreResult<()> {
    // adb shell joins its arguments before the device shell parses them.
    let word = serialize_remote_argv(&[text.into()]);
    adb_device(runner, id, &["shell", "input", "text", &word]).await?;
    Ok(())
}

pub async fn keyevent(runner: &dyn DeviceCommandRunner, id: &str, key: &str) -> CoreResult<()> {
    if !matches!(
        key,
        "HOME" | "BACK" | "APP_SWITCH" | "ENTER" | "DEL" | "POWER" | "VOLUME_UP" | "VOLUME_DOWN"
    ) {
        return Err(CoreError::invalid_argument("Unsupported Android key event"));
    }
    let key = format!("KEYCODE_{key}");
    adb_device(runner, id, &["shell", "input", "keyevent", &key]).await?;
    Ok(())
}

pub async fn screenshot_png(runner: &dyn DeviceCommandRunner, id: &str) -> CoreResult<Vec<u8>> {
    check_png(adb_device(runner, id, &["exec-out", "screencap", "-p"]).await?)
}

pub async fn ui_tree(runner: &dyn DeviceCommandRunner, id: &str) -> CoreResult<String> {
    // /dev/tty requires a device-side PTY, even though the host has no terminal.
    let output = adb_device(
        runner,
        id,
        &["shell", "-tt", "uiautomator", "dump", "/dev/tty"],
    )
    .await?;
    let xml = String::from_utf8(output)
        .map_err(|_| CoreError::new(ErrorCode::ProtocolError, "ADB UI hierarchy is not UTF-8"))?;
    if let Some((prefix, hierarchy)) = xml.split_once("<hierarchy") {
        if let Some(end) = hierarchy.find("</hierarchy>") {
            let start = prefix.find("<?xml ").unwrap_or(prefix.len());
            let end = prefix.len() + "<hierarchy".len() + end + "</hierarchy>".len();
            return Ok(xml[start..end].to_owned());
        }
    }
    Err(CoreError::new(
        ErrorCode::ProtocolError,
        "ADB did not return a UI hierarchy",
    ))
}

pub async fn set_dark_mode(
    runner: &dyn DeviceCommandRunner,
    id: &str,
    dark: bool,
) -> CoreResult<()> {
    let mode = if dark { "yes" } else { "no" };
    adb_device(runner, id, &["shell", "cmd", "uimode", "night", mode]).await?;
    Ok(())
}

pub async fn open_url(runner: &dyn DeviceCommandRunner, id: &str, url: &str) -> CoreResult<()> {
    validate_web_url(url)?;
    let word = serialize_remote_argv(&[url.into()]);
    let output = adb_device(
        runner,
        id,
        &[
            "shell",
            "am",
            "start",
            "-W",
            "-a",
            "android.intent.action.VIEW",
            "-d",
            &word,
        ],
    )
    .await?;
    if String::from_utf8_lossy(&output).lines().any(|line| {
        let line = line.trim_start();
        line.starts_with("Error:") || line.starts_with("Status: timeout")
    }) {
        return Err(CoreError::new(
            ErrorCode::IoError,
            "Android could not open the URL",
        ));
    }
    Ok(())
}
