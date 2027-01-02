use crate::emulation::valid_size;
use crate::endpoint::PidFile;
#[cfg(unix)]
use crate::endpoint::files::uid;
use crate::endpoint::files::{atomic, exclusive, read_owned, read_private};
use crate::protocol::Lineage;
#[cfg(unix)]
use crate::protocol::now_ms;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) mod handover;

pub(crate) struct Recovery<'a> {
    runtime: &'a Path,
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    index: handover::Index,
}

impl<'a> Recovery<'a> {
    pub fn load(runtime: &'a Path, history: Option<&Path>) -> io::Result<Self> {
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        let _ = history;
        Ok(Self {
            runtime,
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            index: handover::Index::load(runtime, history)?,
        })
    }

    pub fn meta(&self, dir: &Path) -> io::Result<Meta> {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            self.index.resolve(dir)
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
        {
            Meta::read(dir)
        }
    }
}

#[cfg(all(test, any(target_os = "macos", target_os = "linux")))]
pub fn recovery_meta(dir: &Path, runtime: &Path) -> io::Result<Meta> {
    Recovery::load(runtime, None)?.meta(dir)
}

const CLAIM_LIMIT: usize = 4096;
const MALFORMED_GRACE: Duration = Duration::from_secs(5);
const START_TIME_TOLERANCE: u64 = 3000;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Claimant {
    pub pid: u32,
    pub nonce: String,
    pub started_at_ms: u64,
}

impl Claimant {
    pub fn valid(&self) -> bool {
        self.pid > 1
            && self.pid <= i32::MAX as u32
            && self.started_at_ms < 1u64 << 53
            && valid_nonce(&self.nonce)
    }

    pub fn same(&self, other: &Self) -> bool {
        self.pid == other.pid
            && self.nonce == other.nonce
            && self.started_at_ms == other.started_at_ms
    }

    pub fn dead(&self, runtime: &Path) -> bool {
        owner_dead(self.pid, &self.nonce, Some(self.started_at_ms), runtime)
    }
}

pub fn valid_nonce(nonce: &str) -> bool {
    (1..=128).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-".contains(&c))
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub exit_code: Option<i32>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub owner_pid: u32,
    pub owner_nonce: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_identity: Option<Lineage>,
}

impl Meta {
    pub fn read(dir: &Path) -> io::Result<Self> {
        let (bytes, _) = read_owned(&dir.join("meta.json"), 64 * 1024, 0o022)?;
        let meta: Self = serde_json::from_slice(&bytes)?;
        if !valid_size(meta.cols, meta.rows)
            || meta.owner_pid == 0
            || meta.owner_pid > i32::MAX as u32
            || meta.owner_nonce.is_empty()
            || meta
                .terminal_identity
                .as_ref()
                .is_some_and(|id| id.lineage_id.is_empty() || id.generation >= 1 << 53)
        {
            return Err(io::Error::other("invalid terminal history metadata"));
        }
        Ok(meta)
    }

    pub fn write(&self, dir: &Path) -> io::Result<()> {
        atomic(&dir.join("meta.json"), &serde_json::to_vec_pretty(self)?)
    }

    pub fn dead(&self, runtime: &Path) -> bool {
        owner_dead(
            self.owner_pid,
            &self.owner_nonce,
            self.owner_started_at_ms,
            runtime,
        )
    }
}

pub fn session_dir(base: &Path, id: &str) -> io::Result<PathBuf> {
    if id.is_empty() || id == "." || id == ".." {
        return Err(io::Error::other(
            "terminal id does not name a history directory",
        ));
    }
    // encodeURIComponent's unescaped set, with uppercase hex bytes.
    let mut segment = String::new();
    for byte in id.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            segment.push(byte.into());
        } else {
            use std::fmt::Write;
            write!(&mut segment, "%{byte:02X}").unwrap();
        }
    }
    Ok(base.join(segment))
}

pub fn entry_id(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let id = percent_encoding::percent_decode_str(name)
        .decode_utf8()
        .ok()?;
    (session_dir(path.parent()?, &id).ok()?.file_name()? == name).then(|| id.into_owned())
}

#[cfg(unix)]
pub fn pid_missing(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 only probes existence. EPERM is not a proof of death.
    unsafe {
        libc::kill(pid, 0) == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
    }
}

#[cfg(windows)]
#[path = "windows.rs"]
mod windows;
#[cfg(windows)]
pub use windows::{pid_missing, process_start};

pub fn owner_dead(pid: u32, nonce: &str, recorded: Option<u64>, runtime: &Path) -> bool {
    if pid_missing(pid) {
        return true;
    }
    #[cfg(unix)]
    {
        let Ok(raw_pid) = i32::try_from(pid) else {
            return false;
        };
        // SAFETY: signal 0 sends no signal. Refuse PID-reuse inference on permission failure.
        if raw_pid <= 1 || unsafe { libc::kill(raw_pid, 0) } != 0 {
            return false;
        }
    }
    let recorded = recorded.or_else(|| pid_record_start(runtime, pid, nonce));
    recorded
        .zip(process_start(pid))
        .is_some_and(|(old, actual)| actual.saturating_sub(old) > START_TIME_TOLERANCE)
}

fn pid_record_start(runtime: &Path, pid: u32, nonce: &str) -> Option<u64> {
    fs::read_dir(runtime)
        .ok()?
        .filter_map(Result::ok)
        .find_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            if !name.starts_with("moshi-") || !name.ends_with(".pid") {
                return None;
            }
            let bytes = read_private(&entry.path(), 4096).ok()?;
            let record: PidFile = serde_json::from_slice(&bytes).ok()?;
            (record.pid == pid && record.launch_nonce == nonce).then_some(record.started_at_ms)
        })
}

#[cfg(unix)]
pub fn process_start(pid: u32) -> Option<u64> {
    let output = crate::session::process::ps(&["-o", "etime=", "-p", &pid.to_string()]).ok()?;
    let elapsed = std::str::from_utf8(&output).ok()?.trim();
    let (days, clock) = elapsed.split_once('-').unwrap_or(("0", elapsed));
    let seconds = clock.split(':').try_fold(0u64, |sum, part| {
        sum.checked_mul(60)?.checked_add(part.parse().ok()?)
    })?;
    let elapsed = days
        .parse::<u64>()
        .ok()?
        .checked_mul(86_400)?
        .checked_add(seconds)?;
    now_ms().checked_sub(elapsed.checked_mul(1000)?)
}

pub fn tombstoned(dir: &Path) -> bool {
    // An unreadable tombstone is still a reason to decline recovery.
    !matches!(fs::symlink_metadata(dir.join("tombstone")), Err(e) if e.kind() == io::ErrorKind::NotFound)
}

#[derive(Clone)]
pub struct RestoreClaim {
    pub dir: PathBuf,
    pub generation: u64,
    claimant: Claimant,
}

fn highest_generation(dir: &Path) -> io::Result<u64> {
    let mut highest = 0;
    for entry in fs::read_dir(dir)? {
        let name = entry?.file_name();
        let generation = name
            .to_str()
            .and_then(|name| name.strip_prefix("restore-")?.strip_suffix(".claim"))
            .filter(|n| {
                (1..=9).contains(&n.len())
                    && !n.starts_with('0')
                    && n.bytes().all(|c| c.is_ascii_digit())
            })
            .and_then(|n| n.parse().ok());
        if let Some(generation) = generation {
            highest = highest.max(generation);
        }
    }
    Ok(highest)
}

fn claim_path(dir: &Path, generation: u64) -> PathBuf {
    dir.join(format!("restore-{generation}.claim"))
}

fn parse_claim(bytes: &[u8]) -> Option<Claimant> {
    serde_json::from_slice::<Claimant>(bytes)
        .ok()
        .filter(Claimant::valid)
}

fn abandoned(bytes: &[u8], info: &fs::Metadata) -> bool {
    static PID: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#""pid"\s*:\s*([0-9]+)\s*[,}]"#).unwrap());
    if !info
        .modified()
        .ok()
        .and_then(|mtime| mtime.elapsed().ok())
        .is_some_and(|age| age >= MALFORMED_GRACE)
    {
        return false;
    }
    let text = String::from_utf8_lossy(bytes);
    let Some(digits) = PID.captures(&text).and_then(|m| m.get(1)) else {
        return true;
    };
    let Some(pid) = digits
        .as_str()
        .parse::<u64>()
        .ok()
        .filter(|pid| *pid <= (1u64 << 53) - 1)
    else {
        return true;
    };
    pid <= 1 || u32::try_from(pid).is_ok_and(pid_missing)
}

impl RestoreClaim {
    #[cfg(test)]
    pub fn acquire(dir: &Path, claimant: &Claimant, runtime: &Path) -> io::Result<Option<Self>> {
        Self::acquire_in(dir, claimant, &Recovery::load(runtime, None)?)
    }

    pub(crate) fn acquire_in(
        dir: &Path,
        claimant: &Claimant,
        recovery: &Recovery<'_>,
    ) -> io::Result<Option<Self>> {
        let runtime = recovery.runtime;
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let entry = fs::symlink_metadata(dir)?;
            if !claimant.valid()
                || !entry.is_dir()
                || entry.uid() != uid()
                || entry.mode() & 0o022 != 0
                || tombstoned(dir)
            {
                return Ok(None);
            }
        }
        #[cfg(windows)]
        {
            if !claimant.valid() || tombstoned(dir) {
                return Ok(None);
            }
            crate::endpoint::files::ensure_dir(dir, false, 0)?;
        }
        let mut content = serde_json::to_vec(claimant)?;
        content.push(b'\n');
        for _ in 0..16 {
            let generation = highest_generation(dir)?;
            if generation > 0 {
                let (bytes, metadata) =
                    read_owned(&claim_path(dir, generation), CLAIM_LIMIT, 0o077)?;
                match parse_claim(&bytes) {
                    Some(holder) if holder.same(claimant) => {
                        let claim = Self {
                            dir: dir.to_owned(),
                            generation,
                            claimant: claimant.clone(),
                        };
                        return Ok(claim.holds().then_some(claim));
                    }
                    Some(holder) if !holder.dead(runtime) => {
                        // A committed transfer supersedes a still-live restore claimant.
                        #[cfg(any(target_os = "macos", target_os = "linux"))]
                        let released = recovery
                            .index
                            .claim_released(dir, runtime, generation, &holder)?;
                        #[cfg(not(any(target_os = "macos", target_os = "linux")))]
                        let released = false;
                        if !released {
                            return Ok(None);
                        }
                    }
                    None if !abandoned(&bytes, &metadata) => return Ok(None),
                    _ => {}
                }
            }
            let next = generation + 1;
            if next > 999_999_999 || tombstoned(dir) {
                return Ok(None);
            }
            if exclusive(&claim_path(dir, next), &content)? {
                let claim = Self {
                    dir: dir.to_owned(),
                    generation: next,
                    claimant: claimant.clone(),
                };
                return Ok(claim.holds().then_some(claim));
            }
        }
        Ok(None)
    }

    pub fn holds(&self) -> bool {
        !tombstoned(&self.dir)
            && highest_generation(&self.dir).ok() == Some(self.generation)
            && read_private(&claim_path(&self.dir, self.generation), CLAIM_LIMIT)
                .ok()
                .and_then(|bytes| parse_claim(&bytes))
                .is_some_and(|owner| owner.same(&self.claimant))
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::endpoint::files::random_hex;
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt, symlink};
    use std::process::Command;
    use std::time::SystemTime;

    fn claimant(pid: u32) -> Claimant {
        Claimant {
            pid,
            nonce: random_hex(8).unwrap(),
            started_at_ms: now_ms(),
        }
    }

    #[test]
    fn claimant_requires_a_javascript_safe_start_timestamp() {
        let mut owner = Claimant {
            pid: 10,
            nonce: "valid".into(),
            started_at_ms: (1u64 << 53) - 1,
        };
        assert!(owner.valid());
        owner.started_at_ms += 1;
        assert!(!owner.valid());
    }

    #[test]
    fn generations_revalidate_refuse_and_advance() {
        let dir = tempfile::tempdir().unwrap();
        let current = claimant(std::process::id());
        let other = claimant(std::process::id());
        let mut previous = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .unwrap();
        let owner = claimant(previous.id());
        previous.wait().unwrap();
        assert!(owner.dead(dir.path()));
        assert!(!current.dead(dir.path()));
        assert!(!owner_dead(0, "invalid", Some(0), dir.path()));
        assert!(
            exclusive(
                &dir.path().join("restore-1.claim"),
                &serde_json::to_vec(&owner).unwrap()
            )
            .unwrap()
        );
        let claim = RestoreClaim::acquire(dir.path(), &current, dir.path())
            .unwrap()
            .unwrap();
        assert_eq!(claim.generation, 2);
        assert!(claim.holds());
        assert!(
            RestoreClaim::acquire(dir.path(), &other, dir.path())
                .unwrap()
                .is_none()
        );
        let reused = RestoreClaim::acquire(dir.path(), &current, dir.path())
            .unwrap()
            .unwrap();
        assert_eq!(reused.generation, 2);
        assert!(
            exclusive(
                &dir.path().join("restore-3.claim"),
                &serde_json::to_vec(&other).unwrap()
            )
            .unwrap()
        );
        assert!(!claim.holds());
        assert!(
            RestoreClaim::acquire(dir.path(), &current, dir.path())
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn torn_claims_observe_grace_and_private_file_rules() {
        let dir = tempfile::tempdir().unwrap();
        let claim_path = dir.path().join("restore-1.claim");
        let current = claimant(std::process::id());
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&claim_path)
            .unwrap();
        file.write_all(b"{\"pid\":").unwrap();
        assert!(
            RestoreClaim::acquire(dir.path(), &current, dir.path())
                .unwrap()
                .is_none()
        );
        file.set_modified(SystemTime::now() - Duration::from_secs(6))
            .unwrap();
        let claim = RestoreClaim::acquire(dir.path(), &current, dir.path())
            .unwrap()
            .unwrap();
        assert_eq!(claim.generation, 2);
        fs::write(dir.path().join("tombstone"), b"ended").unwrap();
        assert!(!claim.holds());
        assert!(
            RestoreClaim::acquire(dir.path(), &current, dir.path())
                .unwrap()
                .is_none()
        );

        let foreign = tempfile::tempdir().unwrap();
        symlink(&claim_path, foreign.path().join("restore-1.claim")).unwrap();
        assert!(RestoreClaim::acquire(foreign.path(), &current, foreign.path()).is_err());
        fs::remove_file(foreign.path().join("restore-1.claim")).unwrap();
        fs::copy(&claim_path, foreign.path().join("restore-1.claim")).unwrap();
        fs::set_permissions(
            foreign.path().join("restore-1.claim"),
            fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(RestoreClaim::acquire(foreign.path(), &current, foreign.path()).is_err());
    }

    #[test]
    fn session_path_uses_the_node_component_encoding() {
        let root = Path::new("/history");
        assert_eq!(
            session_dir(root, "a/../b:😺").unwrap(),
            root.join("a%2F..%2Fb%3A%F0%9F%98%BA")
        );
        assert_eq!(
            entry_id(&root.join("a%2F..%2Fb%3A%F0%9F%98%BA")).as_deref(),
            Some("a/../b:😺")
        );
        assert!(session_dir(root, "..").is_err());
        assert!(entry_id(&root.join("%2E%2E")).is_none());
    }
}
