use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
#[cfg(unix)]
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tempfile::TempDir;

const ELO: &str = env!("CARGO_BIN_EXE_elo");
const MOSHI: &str = env!("CARGO_BIN_EXE_moshi");
const HEADER: &str = "version: 1\nname: Demo\n";

struct Project {
    root: TempDir,
    nested: PathBuf,
}

impl Project {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        fs::write(root.path().join(".git"), "gitdir: /unused").unwrap();
        let nested = root.path().join("nested");
        fs::create_dir(&nested).unwrap();
        Self { root, nested }
    }

    fn contract(&self) -> PathBuf {
        self.root.path().join("elo.yaml")
    }

    fn write_contract(&self, contents: &str) {
        fs::write(self.contract(), contents).unwrap();
    }

    fn command(&self, binary: &str, args: &[&str]) -> Command {
        let mut command = Command::new(binary);
        command
            .current_dir(&self.nested)
            .args(args)
            .env_clear()
            .env("PATH", "");
        for key in ["SystemRoot", "ComSpec"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
    }

    fn run(&self, args: &[&str]) -> Output {
        self.command(ELO, args).output().unwrap()
    }
}

fn stdout(output: &Output) -> &str {
    std::str::from_utf8(&output.stdout).unwrap()
}

fn stderr(output: &Output) -> &str {
    std::str::from_utf8(&output.stderr).unwrap()
}

fn envelope(output: &Output, exit: i32) -> Value {
    assert_eq!(output.status.code(), Some(exit), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    assert_eq!(stdout(output).lines().count(), 1);
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn both_binary_names_have_the_same_help_version_usage_and_skill() {
    let project = Project::new();
    for args in [
        &[][..],
        &["-h"],
        &["worker", "spawn", "--help"],
        &["--version"],
        &["--json", "--version"],
        &["browser", "open", "--json"],
        &["status", "--unknown", "--json"],
        &["skills", "get", "moshi-cli", "--json"],
    ] {
        let elo = project.command(ELO, args).output().unwrap();
        let moshi = project.command(MOSHI, args).output().unwrap();
        assert_eq!(elo.status.code(), moshi.status.code(), "{args:?}");
        assert_eq!(elo.stdout, moshi.stdout, "{args:?}");
        assert_eq!(elo.stderr, moshi.stderr, "{args:?}");
    }
    let help = project.run(&["--json", "--help"]);
    assert_eq!(help.status.code(), Some(0));
    assert!(stdout(&help).contains("ELO Autopilot CLI"));
    assert!(stdout(&help).contains("moshi [--json]"));
    let version = project.run(&["--version", "--json"]);
    assert_eq!(envelope(&version, 0)["result"]["version"], elo_cli::VERSION);
    let error = project.run(&["browser", "open", "--json"]);
    assert_eq!(
        envelope(&error, 1),
        json!({
            "ok": false, "error": "Missing required <url> argument for \u{0060}moshi browser open\u{0060}."
        })
    );
    let skill = project.run(&["skills", "get", "moshi-cli", "--json"]);
    let result = &envelope(&skill, 0)["result"];
    assert_eq!(result["name"], "moshi-cli");
    assert!(
        result["content"]
            .as_str()
            .unwrap()
            .contains("MOSHI_RUN_TOKEN")
    );
}

#[test]
fn init_and_validate_use_the_closest_checkout_and_explicit_paths() {
    let project = Project::new();
    let absent = project.run(&["validate"]);
    assert_eq!(absent.status.code(), Some(1));
    assert!(stderr(&absent).contains("Run 'elo init'"));

    let created = project.run(&["--json", "init"]);
    let initial = fs::read_to_string(project.contract()).unwrap();
    assert!(initial.contains("# Commit this file"));
    let path = envelope(&created, 0)["result"]["path"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        fs::canonicalize(&path).unwrap(),
        project.contract().canonicalize().unwrap()
    );

    project.write_contract("version: 1\nname: Existing\n");
    let refused = project.run(&["init"]);
    assert_eq!(refused.status.code(), Some(1));
    assert!(stderr(&refused).contains("--force"));
    assert!(
        fs::read_to_string(project.contract())
            .unwrap()
            .contains("Existing")
    );

    let forced = project.run(&["init", "--force", "--json"]);
    assert_eq!(envelope(&forced, 0)["ok"], true);
    assert_eq!(initial, fs::read_to_string(project.contract()).unwrap());
    assert!(fs::read_dir(project.root.path()).unwrap().all(|file| {
        !file
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".elo-init-")
    }));
    for args in [
        &["validate", "--json"][..],
        &["validate", "../elo.yaml", "--json"],
        &["validate", "..", "--json"],
    ] {
        let valid = project.run(args);
        assert_eq!(
            envelope(&valid, 0),
            json!({"ok": true,"result": {"valid": true, "version": 1, "path": path}})
        );
    }

    fs::create_dir(project.nested.join(".git")).unwrap();
    assert!(stderr(&project.run(&["validate"])).contains("No elo.yaml found"));
    let result = project.run(&["init"]);
    assert_eq!(result.status.code(), Some(0), "{result:?}");
    assert!(project.nested.join("elo.yaml").is_file());
    assert_eq!(initial, fs::read_to_string(project.contract()).unwrap());
}

#[cfg(unix)]
#[test]
fn init_replaces_a_symlink_atomically_and_validate_checks_canonical_grants() {
    use std::os::unix::fs::symlink;

    let project = Project::new();
    let elsewhere = project.root.path().join("outside.yaml");
    fs::write(&elsewhere, "outside").unwrap();
    symlink(&elsewhere, project.contract()).unwrap();
    assert_eq!(project.run(&["init"]).status.code(), Some(1));
    assert_eq!(project.run(&["init", "--force"]).status.code(), Some(0));
    assert_eq!(fs::read_to_string(elsewhere).unwrap(), "outside");
    assert!(
        !fs::symlink_metadata(project.contract())
            .unwrap()
            .is_symlink()
    );

    symlink("/", project.root.path().join("root-link")).unwrap();
    project.write_contract(&format!(
        "{HEADER}sandbox:\n  additionalWritePaths: [root-link]\n"
    ));
    let invalid = project.run(&["validate", "--json"]);
    assert!(envelope(&invalid, 1)["error"].as_str().unwrap().contains(
        "sandbox.additionalWritePaths[0]: Sandbox grants cannot use the filesystem root."
    ));
}

#[test]
fn doctor_reports_git_agent_availability_and_invalid_contract() {
    let project = Project::new();
    let bin = project.root.path().join("bin");
    fs::create_dir(&bin).unwrap();
    for name in ["git", "codex"] {
        let file = bin.join(if cfg!(windows) {
            format!("{name}.EXE")
        } else {
            name.to_owned()
        });
        fs::write(&file, "This fixture is never executed").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let run = |args: &[&str]| {
        project
            .command(ELO, args)
            .env("PATH", &bin)
            .output()
            .unwrap()
    };
    let healthy = run(&["doctor", "--json"]);
    let result = &envelope(&healthy, 0)["result"];
    assert_eq!(result["healthy"], true);
    assert_eq!(result["runtime"]["supported"], true);
    assert_eq!(result["git"], true);
    assert_eq!(
        result["agents"],
        json!({"codex": true, "claude": false, "gemini": false, "opencode": false})
    );
    assert_eq!(result["projectContract"], "missing");
    assert!(matches!(
        result["sandbox"]["status"].as_str(),
        Some("missing" | "unsupported")
    ));

    project.write_contract("version: 2\nname: Demo\n");
    let invalid = run(&["doctor"]);
    assert_eq!(invalid.status.code(), Some(1));
    assert!(stdout(&invalid).contains("elo.yaml invalid. Run 'elo validate' for details."));
    let unhealthy = project.run(&["doctor", "--json"]);
    assert_eq!(envelope(&unhealthy, 1)["result"]["healthy"], false);
}

fn data_directory(home: &Path) -> PathBuf {
    home.join(if cfg!(target_os = "macos") {
        "Library/Application Support/moshi-hub"
    } else if cfg!(windows) {
        "AppData/Roaming/moshi-hub"
    } else {
        ".config/moshi-hub"
    })
}

#[test]
fn diagnose_redacts_default_logs_and_exports_private_files() {
    let project = Project::new();
    let home = project.root.path().join("Home Folder");
    let data = data_directory(&home);
    fs::create_dir_all(data.join("daemon")).unwrap();
    fs::write(data.join("language.json"), r#"{"language":"zh-CN"}"#).unwrap();
    fs::write(data.join("daemon/moshi-v1-0.1.0+rust.log"), format!(
        "Application started\nAuthorization: Bearer demo-opaque-value\nPath {}/repo\nHost 10.4.3.2\n",
        home.display(),
    )).unwrap();
    let run = |args: &[&str]| {
        project
            .command(ELO, args)
            .env("HOME", &home)
            .env("USERPROFILE", &home)
            .output()
            .unwrap()
    };
    let printed = run(&["diagnose"]);
    assert_eq!(printed.status.code(), Some(0), "{printed:?}");
    assert!(stdout(&printed).contains("# ELO diagnostics"));
    assert!(stdout(&printed).contains("Host [ip]"));
    assert!(!stdout(&printed).contains("demo-opaque-value"));

    let structured = run(&["diagnose", "--json"]);
    let result = envelope(&structured, 0)["result"].clone();
    assert_eq!(result["version"], 1);
    assert_eq!(result["environment"]["language"], "zh-CN");
    assert_eq!(result["projectContract"], "missing");
    assert_eq!(result["log"]["status"], "included");
    assert_eq!(
        result["log"]["tail"],
        json!([
            "Application started",
            "[redacted]",
            "Path ~/repo",
            "Host [ip]"
        ])
    );

    let saved = run(&["diagnose", "--out", "report.JSON", "--json"]);
    assert_eq!(envelope(&saved, 0)["ok"], true);
    let path = project.nested.join("report.JSON");
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(),
        result
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(run(&["diagnose", "--out=report.md"]).status.code(), Some(0));
    assert!(
        fs::read_to_string(project.nested.join("report.md"))
            .unwrap()
            .contains("# ELO diagnostics")
    );
    assert!(stderr(&run(&["diagnose", "--out=report.md"])).contains("EEXIST"));
    assert!(stderr(&run(&["diagnose", "--out", "--json"])).contains("Missing value"));
}

#[test]
fn headless_verification_runs_in_project_directory_and_stops_after_first_failure() {
    let project = Project::new();
    let fail = if cfg!(windows) { "exit /b 7" } else { "exit 7" };
    project.write_contract(&format!(
        "{HEADER}verify:\n  commands:\n    - echo verified > proof.txt\n    - echo second\n"
    ));
    let success = project.run(&["run", "--headless", "--json"]);
    let result = envelope(&success, 0)["result"].clone();
    assert_eq!(result["passed"], true);
    assert_eq!(result["exitCode"], 0);
    assert_eq!(result["checks"][1]["output"], "second");
    assert!(
        fs::read_to_string(project.root.path().join("proof.txt"))
            .unwrap()
            .contains("verified")
    );
    assert!(!project.nested.join("proof.txt").exists());

    project.write_contract(&format!(
        "{HEADER}verify:\n  commands: [\"{fail}\", echo skipped]\n"
    ));
    let failure = project.run(&["run", "--headless", "..", "--json"]);
    assert_eq!(
        envelope(&failure, 7),
        json!({
            "ok": true, "result": {"passed": false, "exitCode": 7, "checks": [{"command": fail, "exitCode": 7, "output": ""}]}
        })
    );

    let not_headless = project.run(&["run"]);
    assert!(stderr(&not_headless).contains("run --headless"));
    project.write_contract(HEADER);
    assert!(stderr(&project.run(&["run", "--headless"])).contains("Add at least one command"));
    for policy in [
        "network: none",
        "mode: read-only",
        "additionalReadPaths: [cache]",
    ] {
        project.write_contract(&format!(
            "{HEADER}sandbox:\n  {policy}\nverify:\n  commands: [echo blocked > blocked.txt]\n"
        ));
        let blocked = project.run(&["run", "--headless", "--json"]);
        assert!(
            envelope(&blocked, 1)["error"]
                .as_str()
                .unwrap()
                .contains("cannot enforce the sandbox policy")
        );
        assert!(!project.root.path().join("blocked.txt").exists());
    }
}

#[cfg(unix)]
#[test]
fn headless_timeout_covers_descendants_after_the_shell_exits() {
    let project = Project::new();
    project.write_contract(&format!(
        "{HEADER}verify:\n  timeoutSeconds: 1\n  commands: ['echo started; /bin/sleep 60 & exit 0', echo skipped]\n"
    ));
    let start = Instant::now();
    let timeout = project.run(&["run", "--headless", "--json"]);
    assert!(start.elapsed() < Duration::from_secs(8));
    let result = envelope(&timeout, 124)["result"].clone();
    assert_eq!(result["checks"].as_array().unwrap().len(), 1);
    assert_eq!(
        result["checks"][0]["output"],
        "started\n\nVerification timed out."
    );
}

#[cfg(unix)]
#[test]
fn headless_interrupt_returns_130_and_cleans_up_the_running_check() {
    use std::process::Stdio;
    use std::thread;

    let project = Project::new();
    project.write_contract(&format!(
        "{HEADER}verify:\n  commands: ['echo started > ready; exec /bin/sleep 60']\n"
    ));
    let mut job = project
        .command(ELO, &["run", "--headless", "--json"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let ready = project.root.path().join("ready");
    let deadline = Instant::now() + Duration::from_secs(5);
    while !ready.exists() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if !ready.exists() {
        let _ = job.kill();
        let details = job.wait_with_output().unwrap();
        panic!("headless runner did not start: {details:?}");
    }
    let status = Command::new("/bin/kill")
        .args(["-TERM", &job.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    let interrupted = job.wait_with_output().unwrap();
    let result = envelope(&interrupted, 130)["result"].clone();
    assert_eq!(result["checks"][0]["output"], "Verification interrupted.");
}
