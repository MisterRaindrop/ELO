use elo_relay_transport::ik;
use semver::Version;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env, fs, io,
    os::unix::{
        fs::{PermissionsExt, symlink},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::time::{Instant, sleep};

use crate::{
    Result,
    store::{
        Store, atomic, atomic_mode, encode, exclusive, json_file, private_dir, random_id, remove,
    },
    tls,
};

const NAME: &str = "elo-uplink.service";
const ENV: &[&str] = &[
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

pub(crate) fn query(cmd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(cmd)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

fn systemd() -> bool {
    query("systemctl", &["--user", "show-environment"]).is_some()
}

fn linger(user: &str) -> Option<bool> {
    query("loginctl", &["show-user", user, "-p", "Linger"]).map(|text| text == "Linger=yes")
}

fn ensure_linger(user: &str) -> bool {
    if linger(user) != Some(true) {
        let _ = query("loginctl", &["enable-linger", user]);
    }
    linger(user) == Some(true)
}

fn unit(program: &Path) -> Result<String> {
    let path = program.to_str().ok_or("invalid executable path")?;
    if path.contains(['\r', '\n']) {
        return Err("invalid executable path".into());
    }
    let path = path
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
        .replace('$', "$$");
    Ok(format!(
        r#"[Unit]
Description=ELO remote host uplink
After=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
ExecStart="{path}" serve
EnvironmentFile=-%h/.config/elo-uplink/service.env
KillMode=process
Restart=always
RestartSec=2
RestartPreventExitStatus=78
UMask=0077

[Install]
WantedBy=default.target
"#
    ))
}

fn environment() -> Result<String> {
    let mut out = String::new();
    for key in ENV {
        if let Ok(value) = env::var(key) {
            if value.contains(['\r', '\n']) {
                return Err("invalid proxy or CA variable".into());
            }
            let value = value
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('$', "\\$")
                .replace('`', "\\`");
            out.push_str(&format!("{key}=\"{value}\"\n"));
        }
    }
    Ok(out)
}

// Detached children inherit the installer's environment. On rollback apply the
// previous service.env instead, decoding only the assignments emitted above.
fn restore_child_env(cmd: &mut Command, saved: &[u8]) -> Result<()> {
    for key in ENV {
        cmd.env_remove(key);
    }
    for line in std::str::from_utf8(saved)?.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if !ENV.contains(&key) {
            continue;
        }
        let mut decoded = String::new();
        let mut chars = value
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(value)
            .chars();
        while let Some(c) = chars.next() {
            decoded.push(if c == '\\' {
                chars.next().ok_or("invalid saved environment escape")?
            } else {
                c
            });
        }
        cmd.env(key, decoded);
    }
    Ok(())
}

fn installed_version(dir: &Path) -> Result<Version> {
    let name = dir
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or("invalid version")?;
    // Legacy links point at versions/<semver>. A build suffix is not a
    // semver prerelease and must not affect downgrade checks or status.
    let version = name
        .rsplit_once('-')
        .filter(|(_, hash)| hash.len() == 12 && hash.bytes().all(|b| b.is_ascii_hexdigit()))
        .map_or(name, |(version, _)| version);
    Ok(Version::parse(version)?)
}

fn stage(root: &Path, old: Option<&Path>) -> Result<PathBuf> {
    let version = Version::parse(env!("CARGO_PKG_VERSION"))?;
    if let Some(prev) = old
        && installed_version(prev)? > version
    {
        return Err("refusing to downgrade elo-uplink".into());
    }
    let bytes = fs::read(env::current_exe()?)?;
    let build = hex::encode(&Sha256::digest(&bytes)[..6]);
    let dir = root.join("versions").join(format!("{version}-{build}"));
    private_dir(&dir)?;
    let dir = dir.canonicalize()?;
    let binary = dir.join("elo-uplink");
    // The service lock serializes installs. Never replace an existing build,
    // even if a short hash collides or a staged file was modified.
    match binary.symlink_metadata() {
        Ok(meta) => {
            if !meta.is_file() || fs::read(&binary)? != bytes {
                return Err("existing elo-uplink build does not match its digest".into());
            }
            if meta.permissions().mode() & 0o777 != 0o700 {
                fs::set_permissions(&binary, fs::Permissions::from_mode(0o700))?;
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => atomic_mode(&binary, &bytes, 0o700)?,
        Err(e) => return Err(e.into()),
    }
    Ok(dir)
}

fn switch(link: &Path, dir: &Path) -> Result<()> {
    let tmp = link.with_extension(random_id());
    symlink(dir, &tmp)?;
    if let Err(err) = fs::rename(&tmp, link) {
        let _ = fs::remove_file(tmp);
        return Err(err.into());
    }
    Ok(())
}

// Publish current last. If a rename fails, put back any auxiliary links
// already changed, including a legacy relative symlink target.
fn publish(links: &[(&Path, &Path)]) -> Result<()> {
    let mut changed = Vec::new();
    for &(link, target) in links {
        let old = match fs::read_link(link) {
            Ok(old) if old == target => continue,
            Ok(old) => Some(old),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        changed.push((link, target, old));
    }
    for (i, (link, target, _)) in changed.iter().enumerate() {
        if let Err(err) = switch(link, target) {
            for (link, _, old) in changed[..i].iter().rev() {
                match old {
                    Some(path) => switch(link, path)?,
                    None => remove(link)?,
                }
            }
            return Err(err);
        }
    }
    Ok(())
}

pub struct RemoteServiceManager {
    store: Store,
    pub(crate) home: PathBuf,
    pub(crate) user: String,
}

#[derive(Clone, Copy, PartialEq)]
enum Start {
    Install,
    Restart,
    Up,
}

impl RemoteServiceManager {
    pub fn new(store: Store) -> Result<Self> {
        let home = store.home()?.to_owned();
        let user = query("id", &["-un"]).unwrap_or_else(|| unsafe { libc::getuid() }.to_string());
        Ok(Self { store, home, user })
    }

    // A process can hold the lifetime lock before its first status write.
    fn alive(&self) -> bool {
        fs::File::open(self.store.path(".serve.lock"))
            .is_ok_and(|lock| matches!(lock.try_lock_shared(), Err(fs::TryLockError::WouldBlock)))
    }

    fn running(&self) -> Option<Value> {
        let pid = fs::read_to_string(self.store.path("serve.pid"))
            .ok()?
            .parse::<u32>()
            .ok()?;
        if !self.alive() {
            return None;
        }
        let status: Value = json_file(&self.store.path("status.json")).ok()?;
        (status["pid"] == pid).then_some(status)
    }

    fn root(&self) -> PathBuf {
        self.home.join(".moshi/uplink")
    }

    pub fn status(&self) -> Value {
        let manager = systemd();
        let linger = linger(&self.user);
        let active = manager && query("systemctl", &["--user", "is-active", NAME]).is_some();
        let state = self.running();
        let diagnostics = manager
            .then(|| {
                query(
                    "systemctl",
                    &[
                        "--user",
                        "show",
                        NAME,
                        "-p",
                        "Result",
                        "-p",
                        "NRestarts",
                        "-p",
                        "ExecMainStatus",
                    ],
                )
            })
            .flatten();
        let installed_version = self
            .root()
            .join("current")
            .canonicalize()
            .ok()
            .and_then(|dir| installed_version(&dir).ok())
            .map(|v| v.to_string());
        let last_status = json_file::<Value>(&self.store.path("status.json")).ok();
        let persistence = if active {
            if linger == Some(true) {
                "systemd-linger"
            } else {
                "systemd-no-linger"
            }
        } else if !manager || state.is_some() {
            "ephemeral-nohup"
        } else {
            "unknown"
        };
        json!({"systemd":manager,"systemd_active":active,"linger":linger,"persistence":persistence,
            "running":self.alive(),"process":state,"last_status":last_status,"version":env!("CARGO_PKG_VERSION"),
            "installed_version":installed_version,"service_diagnostics":diagnostics})
    }

    pub fn inspect(&self, ca: Option<&Path>) -> Result<Value> {
        let mut report = self.status();
        let cfg = {
            let path = self.store.path(".lock");
            let lock = if path.try_exists()? {
                Some(fs::File::open(path)?)
            } else {
                None
            };
            if let Some(lock) = &lock {
                lock.lock_shared()?;
            }
            let cfg = self
                .store
                .path("config.json")
                .try_exists()?
                .then(|| self.store.config())
                .transpose()?;
            report["installed"] =
                json!(self.root().join("current/elo-uplink").is_file() || cfg.is_some());
            report["host_id"] = json!(cfg.as_ref().map(|c| &c.host_id).filter(|x| !x.is_empty()));
            report["space_id"] = json!(cfg.as_ref().map(|c| &c.space_id));
            report["relay_url"] = json!(cfg.as_ref().map(|c| &c.relay_url));
            report["ssh_loopback_port"] = json!(cfg.as_ref().map(|c| c.ssh_loopback_port));
            report["noise_pub_key"] = json!(
                self.store
                    .identity()
                    .ok()
                    .map(|k| encode(&ik::public_key(&k)))
            );
            if let Some(cfg) = &cfg
                && let Some(anchor) = cfg.anchor()?
            {
                let (version, count) = anchor.summary(&self.store, &cfg.host_id)?;
                report["roster_version"] = json!(version);
                report["authorized_clients"] = json!(count);
            } else {
                report["authorized_clients"] = json!(self.store.grants()?.len());
            }
            cfg
        };
        let ca = ca.or_else(|| cfg.as_ref()?.ca_cert_path.as_deref());
        report["ca_available"] = json!(tls::roots(ca).is_ok_and(|store| !store.is_empty()));
        report["fingerprint_configured"] =
            json!(cfg.as_ref().is_some_and(|c| c.fingerprint.is_some()));
        report["proxy_env"] = json!(
            ENV.iter()
                .filter(|name| env::var_os(name).is_some())
                .collect::<Vec<_>>()
        );
        report["home_free_kib"] = json!(
            self.home
                .to_str()
                .and_then(|home| query("df", &["-Pk", home]))
                .and_then(|s| s
                    .lines()
                    .last()?
                    .split_ascii_whitespace()
                    .nth(3)?
                    .parse::<u64>()
                    .ok())
        );
        report["home_executable"] = json!(
            self.home
                .to_str()
                .is_some_and(|p| query("test", &["-x", p]).is_some())
        );
        Ok(report)
    }

    async fn stop_background(&self) -> Result<()> {
        let mut requested = false;
        for _ in 0..40 {
            if !self.alive() {
                return Ok(());
            }
            if !requested && let Some(running) = self.running() {
                atomic(
                    &self.store.path("stop"),
                    running["boot_instance_id"]
                        .as_str()
                        .ok_or("missing boot id")?
                        .as_bytes(),
                )?;
                self.store.notify();
                requested = true;
            }
            sleep(Duration::from_millis(100)).await;
        }
        Err("old background service did not stop".into())
    }

    fn disable(&self) -> Result<()> {
        // disable alone would leave Restart=always in effect for a running unit.
        let stopped = query("systemctl", &["--user", "stop", NAME]);
        query("systemctl", &["--user", "disable", NAME]).ok_or("cannot disable user service")?;
        stopped.ok_or("cannot stop user service")?;
        Ok(())
    }

    /// Caller holds .up.lock. Never reacquire .lock under .service.lock.
    pub async fn stop_for_down(&self) -> Result<()> {
        let lock = self.store.lock().await?;
        let _op = exclusive(&self.store.path(".service.lock"))?;
        drop(lock);
        if self
            .home
            .join(".config/systemd/user")
            .join(NAME)
            .try_exists()?
            && systemd()
        {
            self.disable()?;
        }
        self.stop_background().await
    }

    async fn launch(
        &self,
        dir: &Path,
        managed: bool,
        allow_connecting: bool,
        rollback_env: Option<&[u8]>,
    ) -> Result<&'static str> {
        let program = dir.join("elo-uplink");
        let old = self.running();
        let mut child = if managed {
            if old.is_some() && query("systemctl", &["--user", "is-active", NAME]).is_none() {
                self.stop_background().await?;
            }
            self.write_unit(&program, managed)?;
            query("systemctl", &["--user", "enable", NAME]).ok_or("cannot enable user service")?;
            query("systemctl", &["--user", "restart", NAME])
                .ok_or("cannot restart user service")?;
            None
        } else {
            self.stop_background().await?;
            let mut cmd = Command::new(program);
            if let Some(saved) = rollback_env {
                restore_child_env(&mut cmd, saved)?;
            }
            cmd.arg("serve")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            // Only async-signal-safe libc calls between fork and exec.
            unsafe {
                cmd.pre_exec(|| {
                    if libc::setsid() < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    libc::signal(libc::SIGHUP, libc::SIG_IGN);
                    Ok(())
                });
            }
            Some(cmd.spawn()?)
        };
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut next_check = Instant::now();
        loop {
            if let Some(proc) = child.as_mut()
                && proc.try_wait()?.is_some()
            {
                return Err("background service exited before becoming ready".into());
            }
            let state = self.running();
            let fresh = old.as_ref().is_none_or(|s| {
                state
                    .as_ref()
                    .is_some_and(|new| s["boot_instance_id"] != new["boot_instance_id"])
            });
            if fresh && state.is_some_and(|s| s["state"] == "online") {
                return Ok("online");
            }
            if Instant::now() >= deadline {
                if allow_connecting && fresh && self.alive() {
                    return Ok("connecting");
                }
                break;
            }
            // Type=simple may report a successful restart before exec fails.
            // Catch the failure during RestartSec instead of waiting for a loop.
            if allow_connecting && managed && Instant::now() >= next_check && !self.alive() {
                next_check = Instant::now() + Duration::from_millis(500);
                let state = query(
                    "systemctl",
                    &[
                        "--user",
                        "show",
                        NAME,
                        "-p",
                        "ActiveState",
                        "-p",
                        "SubState",
                    ],
                );
                if state.is_some_and(|text| {
                    text.lines().any(|line| {
                        matches!(
                            line,
                            "ActiveState=failed" | "ActiveState=inactive" | "SubState=auto-restart"
                        )
                    })
                }) {
                    return Err("systemd user service exited before becoming ready".into());
                }
            }
            sleep(Duration::from_millis(100)).await;
        }
        if let Some(mut proc) = child {
            let _ = proc.kill();
            let _ = proc.wait();
        }
        Err("service failed to become ready in 15s".into())
    }

    fn write_unit(&self, program: &Path, managed: bool) -> Result<()> {
        let dir = self.home.join(".config/systemd/user");
        fs::create_dir_all(&dir)?;
        atomic(&dir.join(NAME), unit(program)?.as_bytes())?;
        if managed {
            query("systemctl", &["--user", "daemon-reload"])
                .ok_or("cannot reload systemd user manager")?;
        }
        Ok(())
    }

    pub async fn start(&self, install: bool) -> Result<Value> {
        let _up = self.store.up_lock().await?;
        self.start_mode(if install {
            Start::Install
        } else {
            Start::Restart
        })
        .await
    }

    /// Caller holds .up.lock but has released the configuration lock.
    pub async fn start_for_up(&self) -> Result<Value> {
        self.start_mode(Start::Up).await
    }

    async fn start_mode(&self, mode: Start) -> Result<Value> {
        let install = mode != Start::Restart;
        let root = self.root();
        let current = root.join("current");
        let lock = self.store.lock().await?;
        let _op = exclusive(&self.store.path(".service.lock"))?;
        if self.store.config()?.host_id.is_empty() {
            return Err("run init first".into());
        }
        let old = match current.canonicalize() {
            Ok(dir) => Some(dir),
            Err(e) if e.kind() == io::ErrorKind::NotFound && !current.is_symlink() => None,
            Err(e) => return Err(e.into()),
        };
        let local_bin = self.home.join(".local/bin");
        let link = local_bin.join("elo-uplink");
        if mode == Start::Up {
            fs::create_dir_all(&local_bin)?;
            if link.try_exists()? && !link.is_symlink() {
                return Err(format!("refusing to overwrite {}", link.display()).into());
            }
        }
        let env_file = self.store.path("service.env");
        let previous_env = if install && env_file.try_exists()? {
            Some(fs::read(&env_file)?)
        } else {
            None
        };
        let restore_env = || match &previous_env {
            Some(bytes) => atomic(&env_file, bytes),
            None => remove(&env_file),
        };
        let dir = if install {
            let dir = stage(&root, old.as_deref())?;
            if let Err(err) = atomic(&env_file, environment()?.as_bytes()) {
                // atomic() can fail syncing the parent after the rename.
                restore_env()?;
                return Err(err);
            }
            dir
        } else {
            old.clone().ok_or("service not installed")?
        };
        drop(lock);
        let _ = ensure_linger(&self.user);
        let managed = systemd();
        let first_up = mode == Start::Up && old.is_none();
        let program = current.join("elo-uplink");
        let attempt: Result<_> = async {
            let control = self.launch(&dir, managed, first_up, None).await?;
            self.write_unit(&program, managed)?;
            if install {
                let previous = root.join("previous");
                let mut links = Vec::new();
                if mode == Start::Up {
                    links.push((link.as_path(), program.as_path()));
                }
                if let Some(prev) = &old
                    && *prev != dir
                {
                    links.push((previous.as_path(), prev.as_path()));
                }
                links.push((current.as_path(), dir.as_path()));
                publish(&links)?;
            }
            Ok(control)
        }
        .await;
        let control = match attempt {
            Ok(control) => control,
            Err(err) if !install => return Err(err),
            Err(err) => {
                restore_env().map_err(|e| format!("{err}, environment rollback failed: {e}"))?;
                if let Some(prev) = &old {
                    // Even the identical executable may have failed with a new
                    // proxy or CA. Always restart with the restored environment.
                    let saved = previous_env.as_deref().unwrap_or_default();
                    self.launch(prev, managed, true, Some(saved))
                        .await
                        .map_err(|e| format!("{err}, rollback also failed: {e}"))?;
                    self.write_unit(&program, managed)
                        .map_err(|e| format!("{err}, restoring user unit failed: {e}"))?;
                    return Err(format!("{err}, restored previous version").into());
                }
                if managed {
                    self.disable()
                        .map_err(|e| format!("{err}, cleanup failed: {e}"))?;
                } else {
                    self.stop_background().await?;
                }
                return Err(err);
            }
        };
        let mut status = self.status();
        if mode == Start::Up {
            if !env::var_os("PATH").is_some_and(|p| env::split_paths(&p).any(|d| d == local_bin)) {
                eprintln!(
                    "{} is outside PATH. Run {} to manage this uplink.",
                    local_bin.display(),
                    program.display()
                );
            }
            status["processState"] = json!("running");
            status["controlState"] = json!(control);
        }
        Ok(status)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detached_rollback_replaces_the_installers_proxy_and_ca_environment() {
        let mut cmd = Command::new("elo-uplink");
        cmd.env("HTTPS_PROXY", "new").env("SSL_CERT_FILE", "new");
        restore_child_env(&mut cmd, br#"HTTPS_PROXY="old\$proxy\\path\"""#).unwrap();
        let vars: std::collections::HashMap<_, _> = cmd.get_envs().collect();
        assert_eq!(
            vars[std::ffi::OsStr::new("HTTPS_PROXY")].unwrap(),
            r#"old$proxy\path""#
        );
        assert_eq!(vars[std::ffi::OsStr::new("SSL_CERT_FILE")], None);
    }

    #[test]
    fn unit_has_persistent_retry_and_environment() {
        let text = unit(Path::new("/home/first last/elo-uplink")).unwrap();
        for line in [
            "KillMode=process",
            "Restart=always",
            "RestartSec=2",
            "StartLimitIntervalSec=0",
            "EnvironmentFile=-%h/.config/elo-uplink/service.env",
            "RestartPreventExitStatus=78",
            "ExecStart=\"/home/first last/elo-uplink\" serve",
        ] {
            assert!(text.lines().any(|l| l == line));
        }
        assert!(unit(Path::new("/tmp/program\nExecStart=wrong")).is_err());
    }
}
