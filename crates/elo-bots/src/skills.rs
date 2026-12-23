use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use time::OffsetDateTime;

use crate::{conflict, id, require_text, timestamp};

pub const SKILL_ORIGIN_FILE: &str = ".moshi-origin.json";
pub const SKILL_FILE: &str = "SKILL.md";
pub const MAX_SKILL_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillOrigin {
    pub version: u32,
    pub source: String,
    pub skill_id: String,
    pub app_version: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ignored_bundled_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifiedSkill {
    pub name: String,
    pub sha256: String,
    pub text: String,
    pub origin: SkillOrigin,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInstall {
    pub bot_id: String,
    #[serde(alias = "skillName")]
    pub name: String,
    pub text: String,
    pub sha256: String,
    #[serde(default)]
    pub expected_current_sha256: Option<String>,
}

pub struct BotSkillStore {
    root: PathBuf,
    app_version: String,
}

impl BotSkillStore {
    pub fn new(root: impl Into<PathBuf>, app_version: impl Into<String>) -> Self {
        Self {
            root: root.into(),
            app_version: app_version.into(),
        }
    }

    pub fn verify(&self, bot: &str, name: &str) -> CoreResult<VerifiedSkill> {
        let parent = self.parent(bot, false)?;
        validate_name(name)?;
        let _lock = lock_directory(&parent)?;
        recover(&parent, name)?;
        verified(&parent.join(name), name)
    }

    pub fn list(&self, bot: &str) -> CoreResult<Vec<String>> {
        let parent = match self.parent(bot, false) {
            Ok(parent) => parent,
            Err(error) if error.code == ErrorCode::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let _lock = lock_directory(&parent)?;
        let entries = fs::read_dir(&parent)
            .map_err(io_error)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(io_error)?;
        for entry in &entries {
            if let Some(name) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(".elo-skill-backup-"))
                && validate_name(name).is_ok()
            {
                recover(&parent, name)?;
            }
        }
        let mut names = Vec::new();
        for entry in fs::read_dir(&parent).map_err(io_error)? {
            let entry = entry.map_err(io_error)?;
            if let Ok(name) = entry.file_name().into_string()
                && validate_name(&name).is_ok()
                && entry.file_type().map_err(io_error)?.is_dir()
                && metadata(&entry.path().join(SKILL_FILE))?
                    .is_some_and(|metadata| metadata.is_file())
            {
                names.push(name);
            }
        }
        names.sort();
        Ok(names)
    }

    /// Hash the supplied bytes and compare them to the caller's digest before writing. Updates
    /// also compare the installed bytes with the existing origin and optional optimistic token.
    pub fn install(&self, request: SkillInstall, now: OffsetDateTime) -> CoreResult<VerifiedSkill> {
        validate_name(&request.name)?;
        require_text(&self.app_version, "App version", 200)?;
        validate_text(&request.name, &request.text)?;
        let digest = sha256(request.text.as_bytes());
        if digest != request.sha256 {
            return Err(conflict(
                "The supplied skill digest does not match its content",
            ));
        }
        let parent = self.parent(&request.bot_id, true)?;
        let _lock = lock_directory(&parent)?;
        let name = &request.name;
        recover(&parent, name)?;
        let destination = parent.join(name);
        let baseline = if metadata(&destination)?.is_some() {
            let existing = verified(&destination, name)?;
            if request
                .expected_current_sha256
                .as_ref()
                .is_some_and(|expected| expected != &existing.sha256)
            {
                return Err(conflict("The installed skill has changed"));
            }
            if existing.sha256 == digest {
                return Ok(existing);
            }
            Some(existing)
        } else {
            if request.expected_current_sha256.is_some() {
                return Err(conflict("The installed skill no longer exists"));
            }
            None
        };
        let origin = SkillOrigin {
            version: 1,
            source: "bot-template".into(),
            skill_id: name.clone(),
            app_version: self.app_version.clone(),
            updated_at: timestamp(now)?,
            written_sha256: Some(digest.clone()),
            ignored_bundled_sha256: None,
        };
        let staged = StagedDirectory(parent.join(id(".elo-skill-stage")));
        fs::create_dir(&staged.0).map_err(io_error)?;
        if baseline.is_some() {
            copy_auxiliary_files(&destination, &staged.0, true)?;
        }
        write_new(&staged.0.join(SKILL_FILE), request.text.as_bytes())?;
        let origin_json =
            serde_json::to_vec(&origin).map_err(|error| CoreError::internal(error.to_string()))?;
        write_new(&staged.0.join(SKILL_ORIGIN_FILE), &origin_json)?;
        sync_dir(&staged.0)?;
        if let Some(previous) = &baseline {
            let current = verified(&destination, name)?;
            if current.origin != previous.origin || current.sha256 != previous.sha256 {
                return Err(conflict("The installed skill changed during staging"));
            }
            let backup = backup_path(&parent, name);
            fs::rename(&destination, &backup).map_err(io_error)?;
            let publication = sync_dir(&parent)
                .and_then(|()| fs::rename(&staged.0, &destination).map_err(io_error));
            if let Err(mut error) = publication {
                if let Err(restore) = fs::rename(&backup, &destination) {
                    error
                        .message
                        .push_str(&format!("; skill backup retained for recovery: {restore}"));
                }
                return Err(error);
            }
            // Retain the previous version until the new directory entry is durable.
            sync_dir(&parent)?;
            if let Err(error) = fs::remove_dir_all(&backup) {
                tracing::warn!(%error, "The old skill directory will be removed on the next access");
            }
        } else {
            if metadata(&destination)?.is_some() {
                return Err(conflict("The skill directory was created during staging"));
            }
            fs::rename(&staged.0, &destination).map_err(io_error)?;
            sync_dir(&parent)?;
        }
        Ok(VerifiedSkill {
            name: name.clone(),
            sha256: digest,
            text: request.text,
            origin,
        })
    }

    fn parent(&self, bot: &str, create: bool) -> CoreResult<PathBuf> {
        if !safe_segment(bot, 200) {
            return Err(CoreError::invalid_argument("Invalid Bot ID"));
        }
        if create && metadata(&self.root)?.is_none() {
            fs::create_dir_all(&self.root).map_err(io_error)?;
        }
        ensure_directory(&self.root, false)?;
        let root = self.root.canonicalize().map_err(io_error)?;
        let bot = root.join(bot);
        ensure_directory(&bot, create)?;
        let parent = bot.join("skills");
        ensure_directory(&parent, create)?;
        Ok(parent)
    }
}

pub fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn validate_name(name: &str) -> CoreResult<()> {
    if !safe_segment(name, 64)
        || name.starts_with('-')
        || name.ends_with('-')
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    {
        return Err(CoreError::invalid_argument("Invalid skill name"));
    }
    Ok(())
}

fn safe_segment(value: &str, limit: usize) -> bool {
    let stem = value
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    !value.is_empty()
        && value.len() <= limit
        && !value.ends_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && stem.as_bytes()[3].is_ascii_digit())
}

fn validate_text(name: &str, text: &str) -> CoreResult<()> {
    if text.len() > MAX_SKILL_BYTES || text.contains('\0') {
        return Err(CoreError::invalid_argument(
            "SKILL.md is too large or contains an invalid character",
        ));
    }
    let mut lines = text.lines();
    if lines.next() != Some("---") {
        return Err(CoreError::invalid_argument(
            "SKILL.md requires YAML front matter",
        ));
    }
    let (mut correct_name, mut description, mut closed) = (false, false, false);
    for line in lines {
        if line.trim_end() == "---" {
            closed = true;
            break;
        }
        if let Some(value) = line.strip_prefix("name:") {
            correct_name = value.trim().trim_matches(['\'', '"']) == name;
        }
        if let Some(value) = line.strip_prefix("description:") {
            description = !value.trim().trim_matches(['\'', '"']).is_empty();
        }
    }
    if !closed || !correct_name || !description {
        return Err(CoreError::invalid_argument(
            "SKILL.md requires matching name and a description",
        ));
    }
    Ok(())
}

fn verified(directory: &Path, name: &str) -> CoreResult<VerifiedSkill> {
    ensure_directory(directory, false)?;
    let data = read_regular(&directory.join(SKILL_FILE), MAX_SKILL_BYTES)?;
    let marker = read_regular(&directory.join(SKILL_ORIGIN_FILE), 16 * 1024).map_err(|error| {
        if error.code == ErrorCode::NotFound {
            conflict("The skill has no trusted origin marker")
        } else {
            error
        }
    })?;
    let origin: SkillOrigin =
        serde_json::from_slice(&marker).map_err(|_| conflict("Invalid skill origin marker"))?;
    let digest = sha256(&data);
    if origin.version != 1
        || origin.source != "bot-template"
        || origin.skill_id != name
        || origin.written_sha256.as_deref() != Some(&digest)
    {
        return Err(conflict("Skill content does not match its origin marker"));
    }
    let text = String::from_utf8(data).map_err(|_| conflict("SKILL.md is not UTF-8"))?;
    validate_text(name, &text)?;
    Ok(VerifiedSkill {
        name: name.into(),
        sha256: digest,
        text,
        origin,
    })
}

fn backup_path(parent: &Path, name: &str) -> PathBuf {
    parent.join(format!(".elo-skill-backup-{name}"))
}

fn recover(parent: &Path, name: &str) -> CoreResult<()> {
    let backup = backup_path(parent, name);
    if metadata(&backup)?.is_none() {
        return Ok(());
    }
    ensure_directory(&backup, false)?;
    let destination = parent.join(name);
    if metadata(&destination)?.is_none() {
        fs::rename(backup, destination).map_err(io_error)?;
    } else {
        verified(&destination, name)?;
        fs::remove_dir_all(backup).map_err(io_error)?;
    }
    sync_dir(parent)
}

fn lock_directory(parent: &Path) -> CoreResult<File> {
    let path = parent.join(".elo-skill.lock");
    if metadata(&path)?.is_some_and(|metadata| !metadata.is_file()) {
        return Err(CoreError::forbidden(
            "Skill lock path is not a regular file",
        ));
    }
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(io_error)?;
    lock.lock().map_err(io_error)?;
    Ok(lock)
}

fn ensure_directory(path: &Path, create: bool) -> CoreResult<()> {
    if create && metadata(path)?.is_none() {
        match fs::create_dir(path) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(io_error(error)),
        }
    }
    let metadata =
        metadata(path)?.ok_or_else(|| CoreError::not_found("Skill directory not found"))?;
    if !metadata.is_dir() {
        return Err(CoreError::forbidden("Skill paths must be real directories"));
    }
    Ok(())
}

fn metadata(path: &Path) -> CoreResult<Option<fs::Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(metadata)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io_error(error)),
    }
}

fn read_regular(path: &Path, max: usize) -> CoreResult<Vec<u8>> {
    if !metadata(path)?
        .ok_or_else(|| CoreError::not_found("Skill file not found"))?
        .is_file()
    {
        return Err(CoreError::forbidden("Skills must contain regular files"));
    }
    let mut bytes = Vec::new();
    File::open(path)
        .map_err(io_error)?
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    if bytes.len() > max {
        return Err(CoreError::invalid_argument(
            "Skill file exceeds its size limit",
        ));
    }
    Ok(bytes)
}

fn write_new(path: &Path, content: &[u8]) -> CoreResult<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(io_error)?;
    file.write_all(content).map_err(io_error)?;
    file.sync_all().map_err(io_error)
}

fn copy_auxiliary_files(source: &Path, target: &Path, root: bool) -> CoreResult<()> {
    for entry in fs::read_dir(source).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        let name = entry.file_name();
        if root && (name == SKILL_FILE || name == SKILL_ORIGIN_FILE) {
            continue;
        }
        let kind = entry.file_type().map_err(io_error)?;
        let destination = target.join(&name);
        if kind.is_dir() {
            fs::create_dir(&destination).map_err(io_error)?;
            copy_auxiliary_files(&entry.path(), &destination, false)?;
            sync_dir(&destination)?;
        } else if kind.is_file() {
            let mut source = File::open(entry.path()).map_err(io_error)?;
            let mut target = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(destination)
                .map_err(io_error)?;
            io::copy(&mut source, &mut target).map_err(io_error)?;
            target
                .set_permissions(source.metadata().map_err(io_error)?.permissions())
                .map_err(io_error)?;
            target.sync_all().map_err(io_error)?;
        } else {
            return Err(CoreError::forbidden(
                "A skill contains a symlink or special file",
            ));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn sync_dir(path: &Path) -> CoreResult<()> {
    File::open(path)
        .and_then(|file| file.sync_all())
        .map_err(io_error)
}

#[cfg(not(unix))]
fn sync_dir(_: &Path) -> CoreResult<()> {
    Ok(())
}

fn io_error(error: io::Error) -> CoreError {
    CoreError::new(ErrorCode::IoError, error.to_string())
}

struct StagedDirectory(PathBuf);
impl Drop for StagedDirectory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
