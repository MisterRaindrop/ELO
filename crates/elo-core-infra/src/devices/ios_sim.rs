use std::collections::BTreeMap;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::Deserialize;

use super::{
    DeviceCommandRunner, DeviceInfo, DevicePlatform, DeviceState, check_png, run_checked,
    validate_web_url,
};

#[derive(Deserialize)]
struct SimulatorListing {
    devices: BTreeMap<String, Vec<SimulatorEntry>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimulatorEntry {
    udid: String,
    name: String,
    state: String,
    is_available: Option<bool>,
    device_type_identifier: Option<String>,
}

pub async fn list_ios_simulators(runner: &dyn DeviceCommandRunner) -> CoreResult<Vec<DeviceInfo>> {
    let output = simctl(runner, &["list", "devices", "available", "-j"], None).await?;
    let listing: SimulatorListing = serde_json::from_slice(&output).map_err(|error| {
        CoreError::new(
            ErrorCode::ProtocolError,
            format!("Invalid simctl listing: {error}"),
        )
    })?;

    let mut devices = Vec::new();
    for (runtime, entries) in listing.devices {
        let Some(version) = runtime.strip_prefix("com.apple.CoreSimulator.SimRuntime.iOS-") else {
            continue;
        };
        let os_version = version.replace('-', ".");
        for entry in entries {
            if entry.is_available == Some(false) || !valid_udid(&entry.udid) {
                continue;
            }
            let state = match entry.state.as_str() {
                "Booted" => DeviceState::Booted,
                "Shutdown" => DeviceState::Shutdown,
                _ => DeviceState::Offline,
            };
            let model = entry.device_type_identifier.and_then(|identifier| {
                identifier
                    .strip_prefix("com.apple.CoreSimulator.SimDeviceType.")
                    .filter(|model| !model.is_empty())
                    .map(|model| model.replace('-', " "))
            });
            devices.push(DeviceInfo {
                id: entry.udid,
                name: entry.name,
                platform: DevicePlatform::IosSimulator,
                state,
                os_version: Some(os_version.clone()),
                model,
                is_physical: false,
            });
        }
    }
    Ok(devices)
}

async fn simctl(
    runner: &dyn DeviceCommandRunner,
    args: &[&str],
    stdin: Option<&[u8]>,
) -> CoreResult<Vec<u8>> {
    let mut argv = vec!["simctl"];
    argv.extend_from_slice(args);
    run_checked(runner, "xcrun", &argv, stdin).await
}

fn valid_udid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn validate_udid(udid: &str) -> CoreResult<()> {
    if valid_udid(udid) {
        Ok(())
    } else {
        Err(CoreError::invalid_argument(
            "Expected an iOS simulator UDID",
        ))
    }
}

pub async fn boot(runner: &dyn DeviceCommandRunner, udid: &str) -> CoreResult<()> {
    validate_udid(udid)?;
    simctl(runner, &["boot", udid], None).await?;
    Ok(())
}

pub async fn shutdown(runner: &dyn DeviceCommandRunner, udid: &str) -> CoreResult<()> {
    validate_udid(udid)?;
    simctl(runner, &["shutdown", udid], None).await?;
    Ok(())
}

pub async fn screenshot_png(runner: &dyn DeviceCommandRunner, udid: &str) -> CoreResult<Vec<u8>> {
    validate_udid(udid)?;
    // simctl documents "-" as standard output, but Xcode 26 takes it for a file name.
    let unsaved = |error: std::io::Error| {
        CoreError::new(ErrorCode::IoError, format!("Simulator screenshot: {error}"))
    };
    let directory = tempfile::tempdir().map_err(unsaved)?;
    let file = directory.path().join("screen.png");
    let path = file
        .to_str()
        .ok_or_else(|| CoreError::internal("The temporary folder has an unreadable name"))?;
    simctl(
        runner,
        &["io", udid, "screenshot", "--type=png", path],
        None,
    )
    .await?;
    check_png(tokio::fs::read(&file).await.map_err(unsaved)?)
}

pub async fn open_url(runner: &dyn DeviceCommandRunner, udid: &str, url: &str) -> CoreResult<()> {
    validate_udid(udid)?;
    validate_web_url(url)?;
    simctl(runner, &["openurl", udid, url], None).await?;
    Ok(())
}

pub async fn set_appearance(
    runner: &dyn DeviceCommandRunner,
    udid: &str,
    dark: bool,
) -> CoreResult<()> {
    validate_udid(udid)?;
    let mode = if dark { "dark" } else { "light" };
    simctl(runner, &["ui", udid, "appearance", mode], None).await?;
    Ok(())
}

pub async fn send_push(
    runner: &dyn DeviceCommandRunner,
    udid: &str,
    bundle_id: &str,
    payload_json: &str,
) -> CoreResult<()> {
    validate_udid(udid)?;
    if !bundle_id.contains('.')
        || bundle_id.split('.').any(|part| {
            part.is_empty()
                || part.starts_with('-')
                || !part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return Err(CoreError::invalid_argument(
            "Invalid iOS app bundle identifier",
        ));
    }
    if payload_json.len() > 4096 {
        return Err(CoreError::invalid_argument(
            "Simulator push payload exceeds 4096 bytes",
        ));
    }
    let payload: serde_json::Value = serde_json::from_str(payload_json)
        .map_err(|_| CoreError::invalid_argument("Invalid simulator push payload JSON"))?;
    if !payload.get("aps").is_some_and(serde_json::Value::is_object) {
        return Err(CoreError::invalid_argument(
            "Simulator push payload requires an aps object",
        ));
    }
    simctl(
        runner,
        &["push", udid, bundle_id, "-"],
        Some(payload_json.as_bytes()),
    )
    .await?;
    Ok(())
}
