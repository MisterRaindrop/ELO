//! Skill discovery, content provenance, and managed placements.

mod catalog;
mod remote_install;

pub use catalog::{
    SkillAsset, SkillCatalog, SkillSource, SkillTree, compute_skill_digest, discover_skills,
    read_skill_tree,
};
pub use remote_install::{inspect_remote_skills, install_remote_skill, uninstall_remote_skill};

use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::{
    files::{self, TEXT_LIMIT},
    remote, shim,
};

pub const MAX_SKILL_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_SKILL_FILES: usize = 200;
const MAX_LOCAL_SKILL_BYTES: usize = 64 * 1024 * 1024;
const MAX_LOCAL_SKILL_FILES: usize = 4096;

fn windows_device(part: &str) -> bool {
    let leading = part
        .split('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    matches!(
        leading.as_str(),
        "con" | "conin$" | "conout$" | "prn" | "aux" | "nul"
    ) || ["com", "lpt"].iter().any(|prefix| {
        leading.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

pub fn is_skill_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug.len() <= 64
        && !slug.starts_with('-')
        && slug
            .bytes()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-')
        && !windows_device(slug)
}

pub fn is_skill_tree_path(path: &str) -> bool {
    path.split('/').all(|part| {
        !part.is_empty()
            && !matches!(part, "." | "..")
            && !part.ends_with(['.', ' '])
            && !part.contains([':', '\\', '<', '>', '"', '|', '?', '*'])
            && !part.chars().any(char::is_control)
            && !windows_device(part)
    })
}

fn ignored(part: &str) -> bool {
    let name = part.to_ascii_lowercase();
    name.starts_with('.')
        || name == "node_modules"
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.contains("credentials")
        || name.contains("secret")
        || [".pem", ".key", ".p12", ".pfx", ".jks"]
            .iter()
            .any(|ext| name.ends_with(ext))
}

fn validate_slug(slug: &str) -> CoreResult<()> {
    if !is_skill_slug(slug) {
        return Err(files::malformed("skill slug"));
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillState {
    Installed,
    UpdateAvailable,
    Modified,
    Conflict,
    NotInstalled,
}

impl SkillState {
    pub fn can_sync(self) -> bool {
        matches!(self, Self::NotInstalled | Self::UpdateAvailable)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "mode",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Placement {
    Canonical { path: String },
    Symlink { path: String, link_target: String },
    Copy { path: String },
}

impl Placement {
    fn path(&self) -> &str {
        match self {
            Self::Canonical { path } | Self::Symlink { path, .. } | Self::Copy { path } => path,
        }
    }

    fn mode(&self) -> &'static str {
        match self {
            Self::Canonical { .. } => "canonical",
            Self::Symlink { .. } => "symlink",
            Self::Copy { .. } => "copy",
        }
    }
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Ownership {
    Created,
    Preexisting,
    AdoptedWithConsent,
}

fn preserved(ownership: Option<Ownership>, managed: bool) -> bool {
    ownership == Some(Ownership::Preexisting) || (ownership.is_none() && managed)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReceiptEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ownership: Option<Ownership>,
    source: SkillSource,
    content_digest: String,
    installed_at: String,
    placements: Placements,
}

#[derive(Clone, Serialize, Deserialize)]
struct Placements {
    canonical: Placement,
    claude: Placement,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    agy: Option<Placement>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt<T = ReceiptEntry> {
    schema_version: u8,
    profiles: BTreeMap<String, BTreeMap<String, T>>,
}

impl Receipt {
    fn parse(bytes: Option<&[u8]>) -> CoreResult<Self> {
        let receipt = match bytes {
            Some(bytes) => {
                serde_json::from_slice(bytes).map_err(|_| files::malformed("skill receipt JSON"))?
            }
            None => Self {
                schema_version: 1,
                profiles: BTreeMap::new(),
            },
        };
        if receipt.schema_version != 1
            || receipt.profiles.iter().any(|(profile, entries)| {
                shim::validate_profile(profile).is_err()
                    || entries.iter().any(|(slug, entry)| {
                        !is_skill_slug(slug)
                            || !remote::valid_digest(&entry.content_digest)
                            || !matches!(entry.placements.canonical, Placement::Canonical { .. })
                            || matches!(entry.placements.claude, Placement::Canonical { .. })
                            || matches!(entry.placements.agy, Some(Placement::Canonical { .. }))
                    })
            })
        {
            return Err(files::malformed("skill receipt schema"));
        }
        Ok(receipt)
    }
}

impl<T: Serialize> Receipt<T> {
    fn get(&self, slug: &str, profile: &str) -> CoreResult<Option<&T>> {
        let mut owners = self
            .profiles
            .iter()
            .filter_map(|(profile, entries)| entries.get(slug).map(|entry| (profile, entry)));
        let owner = owners.next();
        if owners.next().is_some() || owner.is_some_and(|(owner, _)| owner != profile) {
            return Err(CoreError::new(
                ErrorCode::Conflict,
                "The skill is owned by another Moshi profile",
            ));
        }
        Ok(owner.map(|(_, entry)| entry))
    }

    fn update(&mut self, profile: &str, slug: &str, receipt: Option<T>) {
        let entries = self.profiles.entry(profile.to_owned()).or_default();
        if let Some(receipt) = receipt {
            entries.insert(slug.to_owned(), receipt);
        } else {
            entries.remove(slug);
        }
    }

    fn bytes(&self) -> CoreResult<Vec<u8>> {
        let mut data =
            serde_json::to_vec(self).map_err(|_| files::malformed("skill receipt JSON"))?;
        data.push(b'\n');
        if data.len() > TEXT_LIMIT {
            return Err(files::malformed("skill receipt length"));
        }
        Ok(data)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillStatus {
    #[serde(flatten)]
    pub asset: SkillAsset,
    pub state: SkillState,
    pub needs_write_permission: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub placements: Vec<SkillPlacement>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillPlacement {
    pub agent: &'static str,
    pub path: String,
    pub mode: &'static str,
    pub ok: bool,
}

struct Inspection<'a> {
    installed_at: Option<&'a str>,
    placements: Option<&'a Placements>,
    preexisting: bool,
    state: SkillState,
    canonical_ok: bool,
    claude_ok: bool,
    agy_ok: bool,
}

impl<'a> Inspection<'a> {
    fn absent() -> Self {
        Self {
            installed_at: None,
            placements: None,
            preexisting: false,
            state: SkillState::NotInstalled,
            canonical_ok: false,
            claude_ok: false,
            agy_ok: false,
        }
    }

    fn ownership(&self, previous: Option<Ownership>, force: bool) -> Ownership {
        if self.preexisting {
            if force {
                Ownership::AdoptedWithConsent
            } else {
                Ownership::Preexisting
            }
        } else {
            previous.unwrap_or(Ownership::Created)
        }
    }

    fn check_change(&self, force: bool) -> CoreResult<()> {
        if self.state == SkillState::Modified && !force {
            return Err(CoreError::new(ErrorCode::Conflict, "modified"));
        }
        Ok(())
    }
}

fn status(
    asset: &SkillAsset,
    write: bool,
    paths: (&str, &str, &str),
    inspected: CoreResult<Inspection<'_>>,
) -> SkillStatus {
    let mut status = SkillStatus {
        asset: asset.clone(),
        state: SkillState::Conflict,
        needs_write_permission: asset.requires_write && !write,
        installed_at: None,
        detail: None,
        placements: Vec::new(),
    };
    match inspected {
        Ok(info) => {
            status.state = info.state;
            status.installed_at = info.installed_at.map(str::to_owned);
            status.placements = vec![
                SkillPlacement {
                    agent: "canonical",
                    path: paths.0.into(),
                    mode: "canonical",
                    ok: info.canonical_ok,
                },
                SkillPlacement {
                    agent: "claude",
                    path: paths.1.into(),
                    mode: info
                        .placements
                        .map_or("symlink", |entry| entry.claude.mode()),
                    ok: info.claude_ok,
                },
                SkillPlacement {
                    agent: "agy",
                    path: paths.2.into(),
                    mode: info
                        .placements
                        .and_then(|entry| entry.agy.as_ref())
                        .map_or("symlink", Placement::mode),
                    ok: info.agy_ok,
                },
            ];
            if info.state == SkillState::Modified {
                status.detail = Some("A managed skill placement changed or is missing".into());
            }
        }
        Err(error) => status.detail = Some(error.message),
    }
    status
}

pub struct LocalSkillInstaller<'a> {
    pub home: &'a Path,
    pub profile: &'a str,
    pub write_enabled: bool,
}

const RECEIPT_PATH: &str = ".moshi/hub-assets/skills-receipt.json";

fn path_text(path: &Path) -> CoreResult<&str> {
    path.to_str()
        .ok_or_else(|| files::malformed("skill path encoding"))
}

impl LocalSkillInstaller<'_> {
    fn paths(&self, slug: &str, create: bool) -> CoreResult<(PathBuf, PathBuf, PathBuf, PathBuf)> {
        shim::validate_profile(self.profile)?;
        validate_slug(slug)?;
        let root = fs::canonicalize(self.home).map_err(files::io_error)?;
        let canonical =
            files::checked_path(&root, Path::new(&format!(".agents/skills/{slug}")), create)?;
        let claude =
            files::checked_path(&root, Path::new(&format!(".claude/skills/{slug}")), create)?;
        let agy = files::checked_path(
            &root,
            Path::new(&format!(".gemini/config/skills/{slug}")),
            create,
        )?;
        let receipt = files::checked_path(&root, Path::new(RECEIPT_PATH), create)?;
        Ok((canonical, claude, agy, receipt))
    }

    pub fn inspect(&self, asset: &SkillAsset) -> SkillStatus {
        let result = || {
            let (canonical, claude, agy, ledger) = self.paths(&asset.slug, false)?;
            let snapshot = files::snapshot(&ledger, TEXT_LIMIT)?;
            let receipt = Receipt::parse(snapshot.as_ref().map(|file| file.bytes.as_slice()))?;
            Ok(status(
                asset,
                self.write_enabled,
                (
                    path_text(&canonical)?,
                    path_text(&claude)?,
                    path_text(&agy)?,
                ),
                inspect_local(
                    self.profile,
                    &asset.slug,
                    &receipt,
                    &canonical,
                    &claude,
                    &agy,
                    Some(asset),
                ),
            ))
        };
        result().unwrap_or_else(|error| status(asset, self.write_enabled, ("", "", ""), Err(error)))
    }

    pub fn install(&self, asset: &SkillAsset, force: bool) -> CoreResult<bool> {
        asset.validate()?;
        self.change(&asset.slug, Some(asset), force)
    }

    pub fn uninstall(&self, slug: &str, force: bool) -> CoreResult<bool> {
        self.change(slug, None, force)
    }

    fn change(&self, slug: &str, asset: Option<&SkillAsset>, force: bool) -> CoreResult<bool> {
        let (_, _, _, ledger) = self.paths(slug, false)?;
        files::sync_lock(&ledger, || {
            let (canonical, claude, agy, ledger) = self.paths(slug, false)?;
            if asset.is_some() {
                let root = fs::canonicalize(self.home).map_err(files::io_error)?;
                files::checked_path(&root, Path::new(RECEIPT_PATH), true)?;
            }
            if files::metadata(
                ledger
                    .parent()
                    .ok_or_else(|| files::malformed("skill receipt path"))?,
            )?
            .is_none()
            {
                return Ok(false);
            }
            let _lock = ReceiptLock::acquire(&ledger.with_extension("lock"))?;
            let snapshot = files::snapshot(&ledger, TEXT_LIMIT)?;
            let mut receipt = Receipt::parse(snapshot.as_ref().map(|file| file.bytes.as_slice()))?;
            let canonical_stamp = files::entry_stamp(&canonical)?;
            let agy_stamp = files::entry_stamp(&agy)?;
            let claude_stamp = files::entry_stamp(&claude)?;
            let inspected = inspect_local(
                self.profile,
                slug,
                &receipt,
                &canonical,
                &claude,
                &agy,
                asset,
            )?;
            let previous = receipt.get(slug, self.profile)?;
            let ownership = inspected.ownership(previous.and_then(|entry| entry.ownership), force);
            let preserve = inspected.preexisting && (!force || asset.is_none());
            inspected.check_change(force)?;
            if (asset.is_some()
                && inspected.state == SkillState::Installed
                && !(inspected.preexisting && force))
                || (asset.is_none() && previous.is_none())
            {
                return Ok(false);
            }
            if asset.is_some()
                && self.paths(slug, true)?
                    != (
                        canonical.clone(),
                        claude.clone(),
                        agy.clone(),
                        ledger.clone(),
                    )
            {
                return Err(files::changed("Skill placement"));
            }
            let mut canonical_swap = Swap::new(&canonical, canonical_stamp)?;
            let mut agy_swap = Swap::new(&agy, agy_stamp)?;
            let mut claude_swap = Swap::new(&claude, claude_stamp)?;
            if let Some(asset) = asset {
                write_tree(&canonical_swap.stage, &asset.files)?;
                let claude_placement = stage_alias(
                    &claude_swap.stage,
                    &claude,
                    &Path::new("../../.agents/skills").join(slug),
                    &asset.files,
                )?;
                let agy_placement = stage_alias(&agy_swap.stage, &agy, &canonical, &asset.files)?;
                receipt.update(
                    self.profile,
                    slug,
                    Some(ReceiptEntry {
                        ownership: Some(ownership),
                        source: asset.source.clone(),
                        content_digest: asset.digest.clone(),
                        installed_at: files::timestamp(),
                        placements: Placements {
                            canonical: Placement::Canonical {
                                path: path_text(&canonical)?.to_owned(),
                            },
                            claude: claude_placement,
                            agy: Some(agy_placement),
                        },
                    }),
                );
            } else {
                receipt.update(self.profile, slug, None);
            }
            let serialized = receipt.bytes()?;
            let publish = (|| {
                if self.paths(slug, false)?
                    != (
                        canonical.clone(),
                        claude.clone(),
                        agy.clone(),
                        ledger.clone(),
                    )
                {
                    return Err(files::changed("Skill placement"));
                }
                if preserve {
                    if files::entry_stamp(&canonical)? != canonical_swap.before
                        || files::entry_stamp(&claude)? != claude_swap.before
                        || files::entry_stamp(&agy)? != agy_swap.before
                    {
                        return Err(files::changed("Preexisting skill placement"));
                    }
                } else if asset.is_none() {
                    agy_swap.publish(false)?;
                    claude_swap.publish(false)?;
                    canonical_swap.publish(false)?;
                } else {
                    canonical_swap.publish(true)?;
                    claude_swap.publish(true)?;
                    agy_swap.publish(true)?;
                }
                files::replace(
                    &ledger,
                    snapshot.as_ref(),
                    &serialized,
                    0o600,
                    false,
                    false,
                    TEXT_LIMIT,
                )
            })();
            if let Err(error) = publish {
                let first = agy_swap.rollback().and(claude_swap.rollback());
                let second = canonical_swap.rollback();
                first.and(second).map_err(|rollback| {
                    CoreError::internal(format!("{}; {}", error.message, rollback.message))
                })?;
                return Err(error);
            }
            canonical_swap.committed = true;
            claude_swap.committed = true;
            agy_swap.committed = true;
            Ok(true)
        })
    }
}

fn inspect_local<'a>(
    profile: &str,
    slug: &str,
    receipt: &'a Receipt,
    canonical: &Path,
    claude: &Path,
    agy: &Path,
    asset: Option<&SkillAsset>,
) -> CoreResult<Inspection<'a>> {
    let canonical_info = files::metadata(canonical)?;
    let agy_info = files::metadata(agy)?;
    let claude_info = files::metadata(claude)?;
    let conflict = |message| CoreError::new(ErrorCode::Conflict, message);
    let existing = receipt.get(slug, profile)?;
    let occupied = canonical_info.is_some() || claude_info.is_some() || agy_info.is_some();
    let prior_user_tree = existing.is_some_and(|entry| {
        preserved(
            entry.ownership,
            matches!(entry.source, SkillSource::Managed { .. }),
        )
    });
    if prior_user_tree && asset.is_none() {
        return Ok(Inspection {
            preexisting: true,
            ..Inspection::absent()
        });
    }
    if (prior_user_tree || (existing.is_none() && occupied))
        && asset.is_some_and(|asset| matches!(asset.source, SkillSource::Managed { .. }))
    {
        let asset = asset.unwrap();
        let mut matches = occupied;
        for (path, info) in [
            (canonical, &canonical_info),
            (claude, &claude_info),
            (agy, &agy_info),
        ] {
            let Some(info) = info else { continue };
            if path != canonical
                && info.is_symlink()
                && fs::canonicalize(path).ok().as_deref() == Some(canonical)
            {
                continue;
            }
            if !info.is_dir() {
                return Err(conflict("Unsafe unmanaged skill placement"));
            }
            matches &= catalog::read_bounded(path, MAX_SKILL_FILES, MAX_SKILL_BYTES)
                .is_ok_and(|tree| compute_skill_digest(&tree) == asset.digest);
        }
        return Ok(Inspection {
            preexisting: true,
            installed_at: existing.map(|entry| entry.installed_at.as_str()),
            placements: None,
            canonical_ok: matches && canonical_info.is_some(),
            claude_ok: matches && claude_info.is_some(),
            agy_ok: matches && agy_info.is_some(),
            state: if !matches {
                SkillState::Modified
            } else if existing.is_some() {
                SkillState::Installed
            } else {
                SkillState::NotInstalled
            },
        });
    }
    if prior_user_tree {
        return Err(conflict("Preserved user skill"));
    }
    let Some(entry) = existing else {
        if canonical_info.is_some() || claude_info.is_some() || agy_info.is_some() {
            return Err(conflict(
                "An unmanaged skill already occupies the destination",
            ));
        }
        return Ok(Inspection::absent());
    };
    if asset.is_some_and(|asset| !asset.source.same_owner(&entry.source))
        || Path::new(entry.placements.canonical.path()) != canonical
        || Path::new(entry.placements.claude.path()) != claude
        || entry
            .placements
            .agy
            .as_ref()
            .is_some_and(|alias| Path::new(alias.path()) != agy)
        || canonical_info.as_ref().is_some_and(|info| !info.is_dir())
    {
        return Err(conflict(
            "Skill placement or provenance does not match its receipt",
        ));
    }
    let read = |path: &Path| {
        if matches!(entry.source, SkillSource::Managed { .. }) {
            catalog::read_bounded(path, MAX_SKILL_FILES, MAX_SKILL_BYTES)
        } else {
            read_skill_tree(path)
        }
    };
    let canonical_ok = read(canonical)
        .ok()
        .is_some_and(|tree| compute_skill_digest(&tree) == entry.content_digest);
    let alias_ok = |path: &Path,
                    registered: Option<&Placement>,
                    info: Option<fs::Metadata>|
     -> CoreResult<bool> {
        Ok(match (registered, info) {
            (_, None) => false,
            (Some(Placement::Symlink { link_target, .. }), Some(info)) if info.is_symlink() => {
                if fs::read_link(path).map_err(files::io_error)? != Path::new(link_target)
                    || (canonical_info.is_some()
                        && fs::canonicalize(path).map_err(files::io_error)? != canonical)
                {
                    return Err(conflict("Agent skill link no longer matches the receipt"));
                }
                canonical_ok
            }
            (Some(Placement::Copy { .. }), Some(info)) if info.is_dir() => read(path)
                .ok()
                .is_some_and(|tree| compute_skill_digest(&tree) == entry.content_digest),
            _ => {
                return Err(conflict(
                    "Agent skill placement no longer matches the receipt",
                ));
            }
        })
    };
    let claude_ok = alias_ok(claude, Some(&entry.placements.claude), claude_info)?;
    let agy_ok = alias_ok(agy, entry.placements.agy.as_ref(), agy_info)?;
    let state = if !canonical_ok || !claude_ok || (entry.placements.agy.is_some() && !agy_ok) {
        SkillState::Modified
    } else if !agy_ok || asset.is_some_and(|asset| asset.digest != entry.content_digest) {
        SkillState::UpdateAvailable
    } else {
        SkillState::Installed
    };
    Ok(Inspection {
        installed_at: Some(&entry.installed_at),
        placements: Some(&entry.placements),
        preexisting: false,
        state,
        canonical_ok,
        claude_ok,
        agy_ok,
    })
}

struct ReceiptLock(PathBuf);

impl ReceiptLock {
    fn acquire(path: &Path) -> CoreResult<Self> {
        match fs::create_dir(path) {
            Ok(()) => Ok(Self(path.to_owned())),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                Err(files::changed("Skill receipt lock"))
            }
            Err(err) => Err(files::io_error(err)),
        }
    }
}

impl Drop for ReceiptLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

struct Swap<'a> {
    destination: &'a Path,
    directory: PathBuf,
    stage: PathBuf,
    backup: PathBuf,
    before: Option<files::Stamp>,
    backed_up: bool,
    published: bool,
    committed: bool,
}

impl<'a> Swap<'a> {
    fn new(destination: &'a Path, before: Option<files::Stamp>) -> CoreResult<Self> {
        let parent = destination
            .parent()
            .ok_or_else(|| files::malformed("skill destination"))?;
        let directory = parent.join(format!(".moshi-skill-{}", Uuid::new_v4()));
        if parent.is_dir() {
            files::private_directory(&directory)?;
        }
        Ok(Self {
            destination,
            stage: directory.join("new"),
            backup: directory.join("old"),
            directory,
            before,
            backed_up: false,
            published: false,
            committed: false,
        })
    }

    fn publish(&mut self, install: bool) -> CoreResult<()> {
        if files::entry_stamp(self.destination)? != self.before {
            return Err(files::changed("Skill placement"));
        }
        if self.before.is_some() {
            fs::rename(self.destination, &self.backup).map_err(files::io_error)?;
            self.backed_up = true;
        }
        if install {
            fs::rename(&self.stage, self.destination).map_err(files::io_error)?;
            self.published = true;
        }
        Ok(())
    }

    fn rollback(&mut self) -> CoreResult<()> {
        if self.published {
            remove_path(self.destination)?;
            self.published = false;
        }
        if self.backed_up {
            if files::metadata(self.destination)?.is_some() {
                return Err(CoreError::internal(format!(
                    "Skill backup retained at {}",
                    self.backup.display()
                )));
            }
            fs::rename(&self.backup, self.destination).map_err(files::io_error)?;
            self.backed_up = false;
        }
        Ok(())
    }
}

impl Drop for Swap<'_> {
    fn drop(&mut self) {
        if self.committed || !self.backed_up {
            if let Err(error) = remove_path(&self.directory) {
                tracing::warn!(%error, "Failed to remove skill staging directory");
            }
        }
    }
}

fn remove_path(path: &Path) -> CoreResult<()> {
    if let Some(info) = files::metadata(path)? {
        if info.is_dir() {
            fs::remove_dir_all(path).map_err(files::io_error)?;
        } else {
            #[cfg(windows)]
            {
                use std::os::windows::fs::FileTypeExt;
                if info.file_type().is_symlink_dir() {
                    return fs::remove_dir(path).map_err(files::io_error);
                }
            }
            fs::remove_file(path).map_err(files::io_error)?;
        }
    }
    Ok(())
}

fn write_tree(destination: &Path, tree: &SkillTree) -> CoreResult<()> {
    files::private_directory(destination)?;
    for (rel, bytes) in tree {
        if rel.split('/').any(ignored) {
            continue;
        }
        let file = files::checked_path(destination, Path::new(rel), true)?;
        files::write_private(&file, bytes, 0o600, MAX_LOCAL_SKILL_BYTES)?;
    }
    Ok(())
}

fn stage_alias(
    stage: &Path,
    destination: &Path,
    target: &Path,
    tree: &SkillTree,
) -> CoreResult<Placement> {
    #[cfg(unix)]
    let result = std::os::unix::fs::symlink(target, stage);
    #[cfg(windows)]
    let result = std::os::windows::fs::symlink_dir(target, stage);
    #[cfg(not(any(unix, windows)))]
    let result = Err(io::Error::from(io::ErrorKind::Unsupported));

    let path = path_text(destination)?.to_owned();
    match result {
        Ok(()) => Ok(Placement::Symlink {
            path,
            link_target: path_text(target)?.to_owned(),
        }),
        Err(err)
            if !cfg!(unix)
                && matches!(
                    err.kind(),
                    io::ErrorKind::PermissionDenied | io::ErrorKind::Unsupported
                ) =>
        {
            write_tree(stage, tree)?;
            Ok(Placement::Copy { path })
        }
        Err(err) if cfg!(windows) && err.raw_os_error() == Some(1314) => {
            write_tree(stage, tree)?;
            Ok(Placement::Copy { path })
        }
        Err(err) => Err(files::io_error(err)),
    }
}
