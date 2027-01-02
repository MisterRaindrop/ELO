use std::sync::Mutex;

use super::*;
use serde_json::json;

const UDID: &str = "F63419C0-BA5D-4282-BC55-55E823985EFA";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";
const ADB_DEVICES: &str = "\
* daemon not running; starting now at tcp:5037\r\n\
* daemon started successfully\r\n\
List of devices attached\r\n\
emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1\r\n\
R5CT123ABCD            device usb:1-2 product:a54x model:SM_A546B device:a54x transport_id:2\r\n\
192.168.1.10:38169     offline transport_id:3\r\n\
ABCDEF012345           unauthorized transport_id:4\r\n\
????????????           no permissions (user in plugdev group) usb:1-1 transport_id:5\r\n\
\n";
const SIMULATORS: &str = r#"{
  "devices": {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-4": [
      {
        "lastBootedAt": "2026-12-12T12:14:50Z",
        "udid": "F63419C0-BA5D-4282-BC55-55E823985EFA",
        "isAvailable": true,
        "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
        "state": "Booted",
        "name": "iPhone 17 Pro"
      },
      {
        "udid": "2E19DDE3-D1BF-49C4-A997-CEB7D0DB3C5F",
        "isAvailable": true,
        "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
        "state": "Shutdown",
        "name": "Research simulator"
      },
      {
        "udid": "BDC6F2F2-9D95-4874-8B44-4B4F967E8A51",
        "isAvailable": false,
        "state": "Shutdown",
        "name": "Unavailable"
      }
    ],
    "com.apple.CoreSimulator.SimRuntime.iOS-18-3": [],
    "com.apple.CoreSimulator.SimRuntime.tvOS-26-4": [
      {
        "udid": "2322B0E9-35E5-4F6D-B7A4-7680225B1304",
        "isAvailable": true,
        "state": "Shutdown",
        "name": "Apple TV"
      }
    ]
  }
}"#;

struct Step<'a> {
    executable: &'a str,
    args: &'a [&'a str],
    input: Option<&'a [u8]>,
    result: CoreResult<CommandOutput>,
}

fn output(stdout: &[u8]) -> CommandOutput {
    CommandOutput {
        stdout: stdout.to_vec(),
        stderr: Vec::new(),
        exit_code: Some(0),
        timed_out: false,
    }
}

fn step<'a>(executable: &'a str, args: &'a [&'a str], stdout: &[u8]) -> Step<'a> {
    Step {
        executable,
        args,
        input: None,
        result: Ok(output(stdout)),
    }
}

#[derive(Default)]
struct MockRunner<'a>(Mutex<Vec<Step<'a>>>);

impl<'a> MockRunner<'a> {
    fn new(steps: Vec<Step<'a>>) -> Self {
        Self(Mutex::new(steps))
    }

    fn assert_finished(&self) {
        assert!(
            self.0.lock().unwrap().is_empty(),
            "unconsumed command expectations"
        );
    }
}

#[async_trait]
impl DeviceCommandRunner for MockRunner<'_> {
    async fn run(
        &self,
        executable: &str,
        args: &[&str],
        stdin: Option<&[u8]>,
    ) -> CoreResult<CommandOutput> {
        // A screenshot goes to a new file each time; the steps know it by its name only.
        let picture = args
            .last()
            .map(std::path::Path::new)
            .filter(|path| path.is_absolute() && path.ends_with("screen.png"));
        let mut known = args.to_vec();
        if picture.is_some() {
            known.pop();
            known.push("screen.png");
        }
        let mut steps = self.0.lock().unwrap();
        let index = steps
            .iter()
            .position(|step| {
                step.executable == executable && step.args == known && step.input == stdin
            })
            .unwrap_or_else(|| panic!("unexpected device command {executable} {args:?}"));
        let mut result = steps.remove(index).result;
        if let (Some(picture), Ok(output)) = (picture, &mut result) {
            std::fs::write(picture, std::mem::take(&mut output.stdout)).unwrap();
        }
        result
    }
}

#[tokio::test]
async fn adb_listing_enriches_online_devices_only() {
    let runner = MockRunner::new(vec![
        step("adb", &["devices", "-l"], ADB_DEVICES.as_bytes()),
        step(
            "adb",
            &[
                "-s",
                "emulator-5554",
                "shell",
                "getprop",
                "ro.build.version.release",
            ],
            b"16\r\n",
        ),
        step(
            "adb",
            &[
                "-s",
                "emulator-5554",
                "shell",
                "getprop",
                "ro.product.model",
            ],
            b"Android SDK built for arm64\n",
        ),
        Step {
            executable: "adb",
            args: &[
                "-s",
                "R5CT123ABCD",
                "shell",
                "getprop",
                "ro.build.version.release",
            ],
            input: None,
            result: Err(CoreError::not_found("device disconnected")),
        },
        step(
            "adb",
            &["-s", "R5CT123ABCD", "shell", "getprop", "ro.product.model"],
            b"\r\n",
        ),
    ]);

    let devices = android::list_android_devices(&runner).await.unwrap();
    assert_eq!(devices.len(), 5);
    assert_eq!(devices[0].platform, DevicePlatform::AndroidEmulator);
    assert_eq!(devices[0].state, DeviceState::Booted);
    assert_eq!(devices[0].os_version.as_deref(), Some("16"));
    assert_eq!(
        devices[0].model.as_deref(),
        Some("Android SDK built for arm64")
    );
    assert!(!devices[0].is_physical);
    assert_eq!(devices[1].platform, DevicePlatform::AndroidPhysical);
    assert_eq!(devices[1].name, "SM A546B");
    assert!(devices[1].is_physical);
    assert_eq!(devices[1].os_version, None);
    assert_eq!(devices[2].state, DeviceState::Offline);
    assert_eq!(devices[3].state, DeviceState::Unauthorized);
    assert_eq!(devices[4].state, DeviceState::Unauthorized);
    assert_eq!(devices[4].id, "????????????");
    runner.assert_finished();
}

#[tokio::test]
async fn simulator_listing_filters_other_runtimes_and_unavailable_devices() {
    let runner = MockRunner::new(vec![step(
        "xcrun",
        &["simctl", "list", "devices", "available", "-j"],
        SIMULATORS.as_bytes(),
    )]);
    let devices = ios_sim::list_ios_simulators(&runner).await.unwrap();
    assert_eq!(devices.len(), 2);
    assert_eq!(
        devices[0],
        DeviceInfo {
            id: UDID.into(),
            name: "iPhone 17 Pro".into(),
            platform: DevicePlatform::IosSimulator,
            state: DeviceState::Booted,
            os_version: Some("26.4".into()),
            model: Some("iPhone 17 Pro".into()),
            is_physical: false,
        }
    );
    assert_eq!(devices[1].model.as_deref(), Some("iPhone 17 Pro"));
    assert_eq!(devices[1].name, "Research simulator");
    assert_eq!(devices[1].state, DeviceState::Shutdown);
    runner.assert_finished();
}

#[tokio::test]
async fn wireless_endpoints_and_pairing_codes_are_validated_before_adb() {
    let runner = MockRunner::new(vec![
        Step {
            input: Some(b"012345\n"),
            ..step(
                "adb", &["pair", "192.168.1.10:38169"],
                b"Enter pairing code: Successfully paired to 192.168.1.10:38169 [guid=adb-device]\n",
            )
        },
        step("adb", &["connect", "[2001:db8::10]:5555"], b"connected to [2001:db8::10]:5555\n"),
        step("adb", &["connect", "pixel.local:5555"], b"failed to connect to pixel.local:5555\n"),
    ]);
    for endpoint in [
        "-H:5555",
        "host:-1",
        "host:0",
        "host:65536",
        "host:+5555",
        "host:55/55",
        "host:5555\n",
        "host:5555 extra",
        "host",
        "https://host:5555",
        "999.1.2.3:5555",
        "2001:db8::10:5555",
        "[bad]:5555",
        "user@host:5555",
    ] {
        assert_eq!(
            android::connect_wireless(&runner, endpoint)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
    }
    for code in ["-12345", "12345", "1234567", "12345\n", "１２３４５６"] {
        assert_eq!(
            android::pair_wireless(&runner, "pixel.local:5555", code)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
    }
    assert!(
        android::pair_wireless(&runner, "192.168.1.10:38169", "012345")
            .await
            .is_ok()
    );
    assert!(
        android::connect_wireless(&runner, "[2001:db8::10]:5555")
            .await
            .is_ok()
    );
    assert_eq!(
        android::connect_wireless(&runner, "pixel.local:5555")
            .await
            .unwrap_err()
            .code,
        ErrorCode::IoError
    );
    runner.assert_finished();
}

#[tokio::test]
async fn invalid_targets_keys_urls_and_pushes_never_spawn_commands() {
    let runner = MockRunner::default();
    for key in ["-d", "MENU", "KEYCODE_HOME", "home", "HOME; id"] {
        assert_eq!(
            android::keyevent(&runner, "emulator-5554", key)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
    }
    for id in ["-d", "--help", "x;id", "name with space", ""] {
        assert_eq!(
            android::tap(&runner, id, 0, 1).await.unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }
    for id in ["--help", "booted", "all", "not-a-udid"] {
        assert_eq!(
            ios_sim::boot(&runner, id).await.unwrap_err().code,
            ErrorCode::InvalidArgument
        );
    }
    for url in [
        "--help",
        "javascript:alert(1)",
        "file:///tmp/test",
        "http:///example.com",
        "https://user@host",
        "https://example.com\\evil",
        "https://example.com:65536",
        "https://example.com/%zz",
        "https://example.com/a b",
    ] {
        assert_eq!(
            ios_sim::open_url(&runner, UDID, url)
                .await
                .unwrap_err()
                .code,
            ErrorCode::InvalidArgument
        );
    }
    assert!(
        ios_sim::send_push(&runner, UDID, "--help", r#"{"aps":{}}"#)
            .await
            .is_err()
    );
    assert!(
        ios_sim::send_push(&runner, UDID, "com.example.app", r#"{"aps":"invalid"}"#)
            .await
            .is_err()
    );
    assert!(
        android::type_text(&runner, "emulator-5554", "a\nb")
            .await
            .is_err()
    );
}

#[tokio::test]
async fn approved_device_commands_send_exact_arguments_and_return_binary_output() {
    const ID: &str = "emulator-5554";
    const URL: &str = "https://example.com/path?a=b&c=d";
    const PUSH: &str = r#"{"aps":{"alert":"hello"}}"#;
    let runner = MockRunner::new(vec![
        step("adb", &["-s", ID, "shell", "input", "tap", "10", "20"], b""),
        step("adb", &["-s", ID, "shell", "input", "swipe", "1", "2", "3", "4", "100"], b""),
        step("adb", &["-s", ID, "shell", "input", "text", "'hi ; $(id) '\"'\"'ok'\"'\"' %'"], b""),
        step("adb", &["-s", ID, "shell", "input", "text", "'s'"], b""),
        step("adb", &["-s", ID, "shell", "input", "keyevent", "KEYCODE_APP_SWITCH"], b""),
        step("adb", &["-s", ID, "exec-out", "screencap", "-p"], PNG),
        step("adb", &["-s", ID, "shell", "-tt", "uiautomator", "dump", "/dev/tty"],
            b"<?xml version='1.0'?><hierarchy rotation=\"0\"><node /></hierarchy>\r\nUI hierchary dumped to: /dev/tty\r\n"),
        step("adb", &["-s", ID, "shell", "cmd", "uimode", "night", "yes"], b""),
        step("adb", &["-s", ID, "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "'https://example.com/path?a=b&c=d'"], b"Status: ok\n"),
        step("xcrun", &["simctl", "boot", UDID], b""),
        step("xcrun", &["simctl", "shutdown", UDID], b""),
        step("xcrun", &["simctl", "io", UDID, "screenshot", "--type=png", "screen.png"], PNG),
        step("xcrun", &["simctl", "openurl", UDID, URL], b""),
        step("xcrun", &["simctl", "ui", UDID, "appearance", "light"], b""),
        Step {
            input: Some(PUSH.as_bytes()),
            ..step("xcrun", &["simctl", "push", UDID, "com.example.app", "-"], b"")
        },
    ]);
    android::tap(&runner, ID, 10, 20).await.unwrap();
    android::swipe(&runner, ID, 1, 2, 3, 4, 100).await.unwrap();
    android::type_text(&runner, ID, "hi ; $(id) 'ok' %s")
        .await
        .unwrap();
    android::keyevent(&runner, ID, "APP_SWITCH").await.unwrap();
    assert_eq!(android::screenshot_png(&runner, ID).await.unwrap(), PNG);
    assert_eq!(
        android::ui_tree(&runner, ID).await.unwrap(),
        "<?xml version='1.0'?><hierarchy rotation=\"0\"><node /></hierarchy>"
    );
    android::set_dark_mode(&runner, ID, true).await.unwrap();
    android::open_url(&runner, ID, URL).await.unwrap();
    ios_sim::boot(&runner, UDID).await.unwrap();
    ios_sim::shutdown(&runner, UDID).await.unwrap();
    assert_eq!(ios_sim::screenshot_png(&runner, UDID).await.unwrap(), PNG);
    ios_sim::open_url(&runner, UDID, URL).await.unwrap();
    ios_sim::set_appearance(&runner, UDID, false).await.unwrap();
    ios_sim::send_push(&runner, UDID, "com.example.app", PUSH)
        .await
        .unwrap();
    runner.assert_finished();
}

#[tokio::test]
async fn registry_fails_closed_for_every_tool_before_parsing_or_running() {
    let registry = DeviceToolRegistry::new(MockRunner::default(), false);
    for name in [
        "device_list",
        "device_open",
        "device_screenshot",
        "device_tap",
        "device_swipe",
        "device_type",
        "device_key",
        "device_ui_tree",
        "device_set_appearance",
        "unknown",
    ] {
        assert_eq!(
            registry
                .dispatch(name, json!({"agentControlEnabled": true}))
                .await
                .unwrap_err()
                .code,
            ErrorCode::Forbidden,
        );
    }
}

#[tokio::test]
async fn registry_routes_json_calls_and_reports_unavailable_backends() {
    const ID: &str = "emulator-5554";
    let runner = MockRunner::new(vec![
        step(
            "xcrun",
            &["simctl", "list", "devices", "available", "-j"],
            SIMULATORS.as_bytes(),
        ),
        Step {
            executable: "adb",
            args: &["devices", "-l"],
            input: None,
            result: Err(CoreError::not_found("adb missing")),
        },
        step(
            "xcrun",
            &[
                "simctl",
                "io",
                UDID,
                "screenshot",
                "--type=png",
                "screen.png",
            ],
            PNG,
        ),
        step(
            "adb",
            &[
                "-s", ID, "shell", "input", "swipe", "1", "2", "3", "4", "100",
            ],
            b"",
        ),
        step("xcrun", &["simctl", "boot", UDID], b""),
        step(
            "adb",
            &["-s", ID, "shell", "cmd", "uimode", "night", "yes"],
            b"",
        ),
    ]);
    let registry = DeviceToolRegistry::new(runner, true);
    let listing = registry.dispatch("device_list", json!({})).await.unwrap();
    assert_eq!(listing["devices"].as_array().unwrap().len(), 2);
    assert_eq!(listing["devices"][0]["platform"], "ios-simulator");
    assert_eq!(listing["devices"][0]["state"], "booted");
    assert_eq!(listing["devices"][0]["osVersion"], "26.4");
    assert_eq!(listing["errors"][0]["backend"], "adb");

    let ios = json!({"id": UDID, "platform": "ios-simulator"});
    let image = registry
        .dispatch("device_screenshot", ios.clone())
        .await
        .unwrap();
    assert_eq!(
        image,
        json!({"data": "iVBORw0KGgo=", "encoding": "base64", "mimeType": "image/png"})
    );
    assert_eq!(
        registry.dispatch("device_open", ios.clone()).await.unwrap(),
        json!({"ok": true})
    );
    assert!(registry.dispatch("device_ui_tree", ios).await.is_err());

    let swipe = json!({
        "id": ID, "platform": "android-emulator", "x1": 1, "y1": 2, "x2": 3, "y2": 4, "durationMs": 100,
    });
    assert_eq!(
        registry.dispatch("device_swipe", swipe).await.unwrap(),
        json!({"ok": true})
    );
    assert_eq!(
        registry
            .dispatch(
                "device_set_appearance",
                json!({
                    "id": ID, "platform": "android-emulator", "dark": true,
                })
            )
            .await
            .unwrap(),
        json!({"ok": true})
    );
    assert!(
        registry
            .dispatch(
                "device_screenshot",
                json!({"id": ID, "platform": "android-physical"})
            )
            .await
            .is_err()
    );
    assert!(
        registry
            .dispatch(
                "device_tap",
                json!({"id": ID, "platform": "android-emulator", "x": -1, "y": 0})
            )
            .await
            .is_err()
    );
    assert!(registry.dispatch("unknown", json!({})).await.is_err());
}
