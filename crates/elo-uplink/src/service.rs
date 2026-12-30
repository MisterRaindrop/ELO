use elo_relay_transport::ik;
use semver::Version;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    fmt::Write as _,
    fs, io,
    os::unix::{
        fs::{PermissionsExt, symlink},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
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
const LAUNCHD_LABEL: &str = "com.misterraindrop.elo.uplink";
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

fn systemd_failed() -> bool {
    query(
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
    )
    .is_some_and(|text| {
        text.lines().any(|line| {
            matches!(
                line,
                "ActiveState=failed" | "ActiveState=inactive" | "SubState=auto-restart"
            )
        })
    })
}

fn launchd(domain: &str) -> bool {
    query("launchctl", &["print", domain]).is_some()
}

// launchctl print includes the job's proxy credentials and inherited environment.
// Keep those blocks out of status, inspect and the installation report.
fn launchd_diagnostics(job: &str) -> String {
    let mut in_env = false;
    job.lines()
        .filter(|line| {
            if in_env {
                in_env = line.trim() != "}";
                return false;
            }
            in_env = line.trim_end().ends_with("environment = {");
            !in_env
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Backend {
    Systemd,
    Launchd,
    Ephemeral,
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

// Only decode the allowlisted assignments written by environment().
fn decoded_env(saved: &[u8]) -> Result<BTreeMap<&str, String>> {
    let mut vars = BTreeMap::new();
    for line in std::str::from_utf8(saved)?.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        if !ENV.contains(&key) {
            continue;
        }
        let mut decoded = String::new();
        let value = match value.strip_prefix('"') {
            Some(quoted) => quoted
                .strip_suffix('"')
                .ok_or("unterminated saved environment value")?,
            None => value,
        };
        let mut chars = value.chars();
        while let Some(c) = chars.next() {
            decoded.push(if c == '\\' {
                chars.next().ok_or("invalid saved environment escape")?
            } else {
                c
            });
        }
        vars.insert(key, decoded);
    }
    Ok(vars)
}

// Detached children inherit the installer's environment. Replace it on rollback.
fn restore_child_env(cmd: &mut Command, saved: &[u8]) -> Result<()> {
    for key in ENV {
        cmd.env_remove(key);
    }
    cmd.envs(decoded_env(saved)?);
    Ok(())
}

fn xml(value: &str) -> Result<String> {
    if value.chars().any(char::is_control) {
        return Err("control characters are invalid in launchd service values".into());
    }
    Ok(value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;"))
}

fn launchd_plist(program: &Path, env_bytes: &[u8], log_path: &Path) -> Result<String> {
    let program = xml(program.to_str().ok_or("invalid executable path")?)?;
    let log = xml(log_path.to_str().ok_or("invalid launchd log path")?)?;
    let vars = decoded_env(env_bytes)?;
    let mut environment = String::new();
    if !vars.is_empty() {
        environment.push_str("  <key>EnvironmentVariables</key>\n  <dict>\n");
        for (key, value) in vars {
            writeln!(
                environment,
                "    <key>{key}</key><string>{}</string>",
                xml(&value)?
            )?;
        }
        environment.push_str("  </dict>\n");
    }
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{program}</string>
    <string>serve</string>
    <string>--launchd</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>2</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
{environment}</dict>
</plist>
"#
    ))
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
    domain: String,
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
        let uid = query("id", &["-u"]).unwrap_or_else(|| unsafe { libc::getuid() }.to_string());
        let user = query("id", &["-un"]).unwrap_or_else(|| uid.clone());
        Ok(Self {
            store,
            home,
            user,
            domain: format!("gui/{uid}"),
        })
    }

    fn plist_path(&self) -> PathBuf {
        self.home
            .join("Library/LaunchAgents")
            .join(format!("{LAUNCHD_LABEL}.plist"))
    }

    fn launchd_target(&self) -> String {
        format!("{}/{LAUNCHD_LABEL}", self.domain)
    }

    fn launchd_job(&self) -> Option<String> {
        query("launchctl", &["print", &self.launchd_target()])
    }

    fn service_env(&self) -> Result<Option<Vec<u8>>> {
        match fs::read(self.store.path("service.env")) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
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
        let systemd = systemd();
        let launchd = launchd(&self.domain);
        let linger = linger(&self.user);
        let systemd_active =
            systemd && query("systemctl", &["--user", "is-active", NAME]).is_some();
        let job = launchd.then(|| self.launchd_job()).flatten();
        let launchd_active = job.is_some();
        let state = self.running();
        let diagnostics = if systemd {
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
        } else {
            job.as_deref().map(launchd_diagnostics)
        };
        let installed_version = self
            .root()
            .join("current")
            .canonicalize()
            .ok()
            .and_then(|dir| installed_version(&dir).ok())
            .map(|v| v.to_string());
        let last_status = json_file::<Value>(&self.store.path("status.json")).ok();
        let persistence = if systemd_active {
            if linger == Some(true) {
                "systemd-linger"
            } else {
                "systemd-no-linger"
            }
        } else if launchd_active {
            "launchd"
        } else if (!systemd && !launchd) || state.is_some() {
            "ephemeral-nohup"
        } else {
            "unknown"
        };
        json!({"systemd":systemd,"systemd_active":systemd_active,"linger":linger,"persistence":persistence,
            "launchd":launchd,"launchd_active":launchd_active,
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
            let binary_installed = self.root().join("current/elo-uplink").is_file();
            report["installed"] = json!(binary_installed);
            report["configured"] = json!(cfg.is_some());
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

    async fn unload_launchd(&self) -> Result<()> {
        if self.launchd_job().is_some() {
            if query("launchctl", &["bootout", &self.launchd_target()]).is_none()
                && self.launchd_job().is_some()
            {
                return Err("cannot unload launchd user agent".into());
            }
        } else if !self.alive() {
            return Ok(());
        } else if self.running().is_some() {
            // A previous SSH-only install may still be running detached.
            self.stop_background().await?;
        }
        // launchd can release the job name and the process lock in either order.
        for attempt in 0..=50 {
            if self.launchd_job().is_none() && !self.alive() {
                return Ok(());
            }
            if attempt < 50 {
                sleep(Duration::from_millis(100)).await;
            }
        }
        Err("previous launchd agent did not unload in time".into())
    }

    async fn disable(&self, backend: Backend) -> Result<()> {
        match backend {
            Backend::Systemd => {
                // disable alone would leave Restart=always in effect for a running unit.
                let stopped = query("systemctl", &["--user", "stop", NAME]);
                query("systemctl", &["--user", "disable", NAME])
                    .ok_or("cannot disable user service")?;
                stopped.ok_or("cannot stop user service")?;
            }
            Backend::Launchd => {
                self.unload_launchd().await?;
                remove(&self.plist_path())?;
            }
            Backend::Ephemeral => {}
        }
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
            self.disable(Backend::Systemd).await?;
        }
        if self.plist_path().try_exists()? {
            if launchd(&self.domain) {
                self.disable(Backend::Launchd).await?;
            } else {
                // Prevent the next GUI login from resurrecting the agent.
                remove(&self.plist_path())?;
            }
        }
        self.stop_background().await
    }

    async fn launch(
        &self,
        dir: &Path,
        backend: Backend,
        allow_connecting: bool,
        rollback_env: Option<&[u8]>,
    ) -> Result<&'static str> {
        let program = dir.join("elo-uplink");
        let old = self.running();
        // Use the same snapshot for bootstrap and the post-readiness plist.
        let env_bytes = match rollback_env {
            Some(saved) => saved,
            None if backend == Backend::Launchd => &self.service_env()?.unwrap_or_default(),
            None => &[],
        };
        let child = match backend {
            Backend::Systemd => {
                if old.is_some() && query("systemctl", &["--user", "is-active", NAME]).is_none() {
                    self.stop_background().await?;
                }
                self.write_unit(&program, backend, env_bytes)?;
                query("systemctl", &["--user", "enable", NAME])
                    .ok_or("cannot enable user service")?;
                query("systemctl", &["--user", "restart", NAME])
                    .ok_or("cannot restart user service")?;
                None
            }
            Backend::Launchd => {
                self.unload_launchd().await?;
                self.write_unit(&program, backend, env_bytes)?;
                let plist = self.plist_path();
                let path = plist.to_str().ok_or("invalid launchd plist path")?;
                let args = ["bootstrap", &self.domain, path];
                if query("launchctl", &args).is_none() {
                    if self.launchd_job().is_some() {
                        return Err("cannot bootstrap launchd user agent".into());
                    }
                    sleep(Duration::from_millis(200)).await;
                    query("launchctl", &args).ok_or("cannot bootstrap launchd user agent")?;
                }
                None
            }
            Backend::Ephemeral => {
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
            }
        };
        let control = self
            .wait_ready(backend, old.as_ref(), child, allow_connecting)
            .await?;
        // Future logins should follow current without restarting the verified process.
        self.write_unit(&self.root().join("current/elo-uplink"), backend, env_bytes)?;
        Ok(control)
    }

    async fn wait_ready(
        &self,
        backend: Backend,
        old: Option<&Value>,
        mut child: Option<Child>,
        allow_connecting: bool,
    ) -> Result<&'static str> {
        let deadline = Instant::now() + Duration::from_secs(15);
        let check_interval = Duration::from_millis(500);
        let mut next_check = Instant::now();
        if backend == Backend::Launchd {
            next_check += check_interval;
        }
        loop {
            if let Some(proc) = child.as_mut()
                && proc.try_wait()?.is_some()
            {
                return Err("background service exited before becoming ready".into());
            }
            let state = self.running();
            let fresh = old.is_none_or(|s| {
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
            // A service manager may accept the request before exec fails.
            if allow_connecting
                && backend != Backend::Ephemeral
                && Instant::now() >= next_check
                && !self.alive()
            {
                next_check = Instant::now() + check_interval;
                match backend {
                    Backend::Launchd if self.launchd_job().is_none() => {
                        return Err("launchd user agent exited before becoming ready".into());
                    }
                    Backend::Systemd if systemd_failed() => {
                        return Err("systemd user service exited before becoming ready".into());
                    }
                    _ => {}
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

    fn write_unit(&self, program: &Path, backend: Backend, env_bytes: &[u8]) -> Result<()> {
        if backend == Backend::Launchd {
            let plist = launchd_plist(program, env_bytes, &self.store.path("launchd.log"))?;
            let path = self.plist_path();
            fs::create_dir_all(path.parent().expect("LaunchAgents directory"))?;
            return atomic(&path, plist.as_bytes());
        }
        let dir = self.home.join(".config/systemd/user");
        fs::create_dir_all(&dir)?;
        atomic(&dir.join(NAME), unit(program)?.as_bytes())?;
        if backend == Backend::Systemd {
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
        let program = current.join("elo-uplink");
        let mut publish_local_link = false;
        let mut preserved_local_bin = false;
        if mode == Start::Up {
            match fs::symlink_metadata(&link) {
                Ok(meta) if meta.file_type().is_symlink() => match fs::read_link(&link) {
                    Ok(target) if target == program => publish_local_link = true,
                    _ => preserved_local_bin = true,
                },
                Ok(_) => {
                    // Preserve any pre-existing file or directory at ~/.local/bin/elo-uplink
                    // instead of aborting `up` after relay registration.
                    preserved_local_bin = true;
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => {
                    fs::create_dir_all(&local_bin)?;
                    publish_local_link = true;
                }
                Err(e) => return Err(e.into()),
            }
        }
        let env_file = self.store.path("service.env");
        let previous_env = if install { self.service_env()? } else { None };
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
        // On logind hosts enabling linger can start the user manager itself.
        if linger(&self.user).is_some() {
            let _ = ensure_linger(&self.user);
        }
        let backend = if systemd() {
            Backend::Systemd
        } else if launchd(&self.domain) {
            Backend::Launchd
        } else {
            Backend::Ephemeral
        };
        let first_up = mode == Start::Up && old.is_none();
        let attempt: Result<_> = async {
            let control = self.launch(&dir, backend, first_up, None).await?;
            if install {
                let previous = root.join("previous");
                let mut links = Vec::new();
                if publish_local_link {
                    links.push((link.as_path(), program.as_path()));
                }
                if let Some(prev) = &old
                    && *prev != dir
                {
                    links.push((previous.as_path(), prev.as_path()));
                }
                links.push((current.as_path(), dir.as_path()));
                publish(&links)?;
                if preserved_local_bin {
                    eprintln!(
                        "Preserving existing {}. Run {} to manage this uplink.",
                        link.display(),
                        program.display()
                    );
                }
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
                    self.launch(prev, backend, true, Some(saved))
                        .await
                        .map_err(|e| format!("{err}, rollback also failed: {e}"))?;
                    return Err(format!("{err}, restored previous version").into());
                }
                self.disable(backend)
                    .await
                    .map_err(|e| format!("{err}, cleanup failed: {e}"))?;
                if backend != Backend::Systemd {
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
    fn launchd_plist_escapes_paths_and_decodes_only_saved_service_variables() {
        let program = Path::new("/Users/a & <b>/elo-uplink");
        let log = Path::new("/Users/\"log's\"/launchd.log");
        let plist = launchd_plist(
            program,
            br#"HTTPS_PROXY="https://p\$a\\ss\"@host/?x=1&y=2"
SSL_CERT_FILE="/certs/ca.pem"
OTHER="ignore"
"#,
            log,
        )
        .unwrap();
        for field in [
            "<key>Label</key><string>com.misterraindrop.elo.uplink</string>",
            "<string>/Users/a &amp; &lt;b&gt;/elo-uplink</string>",
            "<string>serve</string>",
            "<string>--launchd</string>",
            "<key>RunAtLoad</key><true/>",
            "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
            "<key>ThrottleInterval</key><integer>2</integer>",
            "<key>ProcessType</key><string>Background</string>",
            "<key>Umask</key><integer>63</integer>",
            "<key>StandardOutPath</key><string>/Users/&quot;log&apos;s&quot;/launchd.log</string>",
            "<key>StandardErrorPath</key><string>/Users/&quot;log&apos;s&quot;/launchd.log</string>",
            "<key>EnvironmentVariables</key>",
            r#"<key>HTTPS_PROXY</key><string>https://p$a\ss&quot;@host/?x=1&amp;y=2</string>"#,
            "<key>SSL_CERT_FILE</key><string>/certs/ca.pem</string>",
        ] {
            assert!(plist.contains(field), "{field}");
        }
        assert!(!plist.contains("OTHER"));
        assert!(
            !launchd_plist(program, b"OTHER=ignore\n", log)
                .unwrap()
                .contains("EnvironmentVariables")
        );
        assert!(launchd_plist(Path::new("bad\nprogram"), b"", log).is_err());
        assert!(launchd_plist(program, b"", Path::new("bad\rlog")).is_err());
        assert!(launchd_plist(program, b"HTTPS_PROXY=\"bad\0proxy\"", log).is_err());
        assert!(launchd_plist(program, b"HTTPS_PROXY=\"bad\nproxy\"", log).is_err());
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
