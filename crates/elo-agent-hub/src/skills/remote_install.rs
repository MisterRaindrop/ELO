use std::collections::{BTreeMap, BTreeSet};

use elo_protocol::{
    error::{CoreError, CoreResult, ErrorCode},
    traits::RemoteCommandRunnerApi,
};

use crate::{
    files::{self, TEXT_LIMIT},
    remote, shim,
};

use super::{
    Inspection, Ownership, Receipt, SkillAsset, SkillSource, SkillState, SkillStatus, SkillTree,
    ignored, is_skill_tree_path, preserved, status, validate_slug,
};

const PROBE: &str = concat!(
    include_str!("../scripts/skills-common.sh"),
    include_str!("../scripts/skills-tree.sh"),
    include_str!("../scripts/skills-inspect.sh")
);
const COMMIT: &str = concat!(
    include_str!("../scripts/skills-common.sh"),
    include_str!("../scripts/skills-tree.sh"),
    include_str!("../scripts/skills-change.sh")
);

// The enclosing map already binds the profile and slug. No local origin or path
// metadata belongs in the SSH payload, even when rewriting an older ledger.
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
enum SourceKind {
    Managed,
    Builtin,
    KbEntry,
}

fn source_kind(source: &SkillSource) -> SourceKind {
    match source {
        SkillSource::Managed { .. } => SourceKind::Managed,
        SkillSource::Builtin { .. } => SourceKind::Builtin,
        SkillSource::KbEntry { .. } => SourceKind::KbEntry,
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RemoteEntry {
    source_kind: SourceKind,
    content_digest: String,
    installed_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ownership: Option<Ownership>,
}

type RemoteReceipt = Receipt<RemoteEntry>;

fn remote_receipt(bytes: Option<&[u8]>) -> CoreResult<RemoteReceipt> {
    if let Some(bytes) = bytes {
        if let Ok(receipt) = serde_json::from_slice::<RemoteReceipt>(bytes) {
            if receipt.schema_version != 1
                || receipt.profiles.iter().any(|(profile, entries)| {
                    shim::validate_profile(profile).is_err()
                        || entries.iter().any(|(slug, entry)| {
                            !super::is_skill_slug(slug)
                                || !remote::valid_digest(&entry.content_digest)
                        })
                })
            {
                return Err(files::malformed("remote skill receipt schema"));
            }
            return Ok(receipt);
        }
    }
    let legacy = Receipt::parse(bytes)?;
    let mut receipt = RemoteReceipt {
        schema_version: 1,
        profiles: BTreeMap::new(),
    };
    for (profile, entries) in legacy.profiles {
        for (slug, entry) in entries {
            receipt.update(
                &profile,
                &slug,
                Some(RemoteEntry {
                    source_kind: source_kind(&entry.source),
                    ownership: entry.ownership,
                    content_digest: entry.content_digest,
                    installed_at: entry.installed_at,
                }),
            );
        }
    }
    Ok(receipt)
}

struct RemotePlacement {
    evidence: String,
    canonical: String,
    agy_kind: String,
    agy_target: String,
    agy_resolves: bool,
    canonical_kind: String,
    claude_kind: String,
    digest: String,
    link_target: String,
    resolves: bool,
    absolute_link: bool,
}

impl RemotePlacement {
    fn parse(line: &str) -> CoreResult<Self> {
        if line == "unsafe" {
            return Err(CoreError::forbidden("Remote skill placement is unsafe"));
        }
        let fields: Vec<_> = line.split('\t').collect();
        let [
            canonical,
            claude,
            canonical_kind,
            claude_kind,
            digest,
            _,
            _,
            link_target,
            resolves @ ("yes" | "no"),
            mode @ ("relative" | "absolute"),
            agy,
            agy_kind,
            _,
            agy_target,
            agy_resolves @ ("yes" | "no"),
        ] = fields.as_slice()
        else {
            return Err(files::malformed("remote skill placement response"));
        };
        let canonical = remote::decode_text(canonical)?;
        let claude = remote::decode_text(claude)?;
        remote::remote_path(&canonical)?;
        remote::remote_path(&claude)?;
        let agy = remote::decode_text(agy)?;
        remote::remote_path(&agy)?;
        Ok(Self {
            evidence: line.to_owned(),
            canonical,
            agy_kind: (*agy_kind).into(),
            agy_target: remote::decode_text(agy_target)?,
            agy_resolves: *agy_resolves == "yes",
            canonical_kind: (*canonical_kind).into(),
            claude_kind: (*claude_kind).into(),
            digest: (*digest).into(),
            link_target: remote::decode_text(link_target)?,
            resolves: *resolves == "yes",
            absolute_link: *mode == "absolute",
        })
    }

    fn check<'a>(
        &self,
        receipt: &'a RemoteReceipt,
        slug: &str,
        profile: &str,
        asset: Option<&SkillAsset>,
    ) -> CoreResult<Inspection<'a>> {
        let conflict = |message| CoreError::new(ErrorCode::Conflict, message);
        let existing = receipt.get(slug, profile)?;
        let occupied = self.canonical_kind != "missing"
            || self.claude_kind != "missing"
            || self.agy_kind != "missing";
        let user_tree = existing.is_some_and(|entry| {
            preserved(entry.ownership, entry.source_kind == SourceKind::Managed)
        });
        if user_tree && asset.is_none() {
            return Ok(Inspection {
                preexisting: true,
                ..Inspection::absent()
            });
        }
        if let (Some(entry), Some(asset)) = (existing, asset) {
            if source_kind(&asset.source) != entry.source_kind {
                return Err(conflict(
                    "Remote skill provenance does not match its receipt",
                ));
            }
        }
        if user_tree || (existing.is_none() && occupied) {
            if let Some(asset) =
                asset.filter(|asset| matches!(asset.source, SkillSource::Managed { .. }))
                && self.canonical_kind == "dir"
                && (self.claude_kind == "missing" || self.resolves)
                && (self.agy_kind == "missing" || self.agy_resolves)
            {
                let matches = self.digest == asset.digest;
                return Ok(Inspection {
                    preexisting: true,
                    installed_at: existing.map(|entry| entry.installed_at.as_str()),
                    placements: None,
                    canonical_ok: matches,
                    claude_ok: matches && self.resolves,
                    agy_ok: matches && self.agy_resolves,
                    state: if !matches {
                        SkillState::Modified
                    } else if existing.is_some() {
                        SkillState::Installed
                    } else {
                        SkillState::NotInstalled
                    },
                });
            }
            return Err(conflict(
                "An unmanaged skill already occupies the remote destination",
            ));
        }
        let Some(entry) = existing else {
            return Ok(Inspection::absent());
        };
        if !matches!(self.canonical_kind.as_str(), "missing" | "dir") {
            return Err(conflict("Invalid canonical skill destination"));
        }
        let target = if self.absolute_link {
            self.canonical.clone()
        } else {
            format!("../../.agents/skills/{slug}")
        };
        if self.claude_kind != "missing"
            && (self.claude_kind != "link"
                || self.link_target != target
                || (self.canonical_kind == "dir" && !self.resolves))
        {
            return Err(conflict(
                "Remote Claude skill link no longer matches its receipt",
            ));
        }
        if self.agy_kind != "missing"
            && (self.agy_kind != "link"
                || self.agy_target != self.canonical
                || (self.canonical_kind == "dir" && !self.agy_resolves))
        {
            return Err(conflict(
                "Remote Antigravity skill link no longer matches its receipt",
            ));
        }
        let canonical_ok = self.digest == entry.content_digest;
        let agy_ok = self.agy_resolves && canonical_ok;
        let claude_ok = self.resolves && canonical_ok;
        let state = if !canonical_ok {
            SkillState::Modified
        } else if !agy_ok
            || !claude_ok
            || asset.is_some_and(|asset| asset.digest != entry.content_digest)
        {
            SkillState::UpdateAvailable
        } else {
            SkillState::Installed
        };
        Ok(Inspection {
            installed_at: Some(&entry.installed_at),
            placements: None,
            preexisting: false,
            canonical_ok,
            claude_ok,
            agy_ok,
            state,
        })
    }
}

struct RemoteSnapshot {
    home: String,
    hash: String,
    receipt: RemoteReceipt,
    placements: BTreeMap<String, CoreResult<RemotePlacement>>,
}

async fn probe(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    slugs: &[&str],
) -> CoreResult<RemoteSnapshot> {
    for slug in slugs {
        validate_slug(slug)?;
    }
    let stdout = remote::script(
        runner,
        host,
        "moshi-remote-skills-probe",
        PROBE,
        slugs,
        None,
    )
    .await?;
    let fields = remote::frame(
        &stdout,
        "MOSHI_SKILLS_V1",
        "MOSHI_SKILLS_END",
        slugs.len() + 3,
    )?;
    let home = remote::decode_text(fields[0])?;
    remote::remote_path(&home)?;
    let hash = fields[1];
    let receipt = if hash == "missing" && fields[2].is_empty() {
        remote_receipt(None)?
    } else if remote::valid_digest(hash) {
        let bytes = remote::decode(fields[2])?;
        if bytes.len() > TEXT_LIMIT || files::sha256(&bytes) != hash {
            return Err(files::changed("Remote skill receipt"));
        }
        remote_receipt(Some(&bytes))?
    } else {
        return Err(CoreError::forbidden(
            "Cannot safely read the remote skill receipt",
        ));
    };
    let placements = slugs
        .iter()
        .zip(&fields[3..])
        .map(|(slug, placement)| ((*slug).to_owned(), RemotePlacement::parse(placement)))
        .collect();
    Ok(RemoteSnapshot {
        home,
        hash: hash.to_owned(),
        receipt,
        placements,
    })
}

pub async fn inspect_remote_skills(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    profile: &str,
    assets: &[SkillAsset],
    write_enabled: bool,
) -> CoreResult<Vec<SkillStatus>> {
    shim::validate_profile(profile)?;
    let assets: Vec<_> = assets
        .iter()
        .filter(|asset| asset.remote_supported)
        .collect();
    if assets.is_empty() {
        return Ok(Vec::new());
    }
    let slugs: Vec<_> = assets.iter().map(|asset| asset.slug.as_str()).collect();
    let snapshot = probe(runner, host, &slugs).await?;
    Ok(assets
        .into_iter()
        .map(|asset| {
            let inspected = snapshot.placements[&asset.slug]
                .as_ref()
                .map_err(Clone::clone)
                .and_then(|placement| {
                    placement.check(&snapshot.receipt, &asset.slug, profile, Some(asset))
                });
            let canonical = remote::join(&snapshot.home, &format!(".agents/skills/{}", asset.slug));
            let claude = remote::join(&snapshot.home, &format!(".claude/skills/{}", asset.slug));
            let agy = remote::join(
                &snapshot.home,
                &format!(".gemini/config/skills/{}", asset.slug),
            );
            status(asset, write_enabled, (&canonical, &claude, &agy), inspected)
        })
        .collect())
}

pub async fn install_remote_skill(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    profile: &str,
    asset: &SkillAsset,
    force: bool,
    confirm_kb: bool,
) -> CoreResult<bool> {
    asset.validate()?;
    if !asset.remote_supported {
        return Err(CoreError::forbidden(
            "This skill does not support remote installation",
        ));
    }
    if matches!(asset.source, SkillSource::KbEntry { .. }) && !confirm_kb {
        return Err(CoreError::new(ErrorCode::Conflict, "kb_entry_skill"));
    }
    change(runner, host, profile, &asset.slug, Some(asset), force).await
}

pub async fn uninstall_remote_skill(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    profile: &str,
    slug: &str,
    force: bool,
) -> CoreResult<bool> {
    change(runner, host, profile, slug, None, force).await
}

async fn change(
    runner: &dyn RemoteCommandRunnerApi,
    host: &str,
    profile: &str,
    slug: &str,
    asset: Option<&SkillAsset>,
    force: bool,
) -> CoreResult<bool> {
    shim::validate_profile(profile)?;
    validate_slug(slug)?;
    let archive = asset.map(|asset| pack_tar(&asset.files)).transpose()?;
    let encoded = archive.as_ref().map(|archive| remote::encode(archive));
    let archive_hash = archive.as_ref().map(files::sha256).unwrap_or_default();
    for _ in 0..4 {
        let mut snapshot = match probe(runner, host, &[slug]).await {
            Err(error) if error.retryable => continue,
            result => result?,
        };
        let item = snapshot
            .placements
            .remove(slug)
            .ok_or_else(|| files::malformed("remote skill placement"))??;
        let inspected = item.check(&snapshot.receipt, slug, profile, asset)?;
        inspected.check_change(force)?;
        let previous = snapshot.receipt.get(slug, profile)?;
        let preserve = inspected.preexisting && (!force || asset.is_none());
        if (asset.is_some()
            && inspected.state == SkillState::Installed
            && !(inspected.preexisting && force))
            || (asset.is_none() && previous.is_none())
        {
            return Ok(false);
        }
        let entry = asset.map(|asset| RemoteEntry {
            ownership: Some(inspected.ownership(previous.and_then(|e| e.ownership), force)),
            source_kind: source_kind(&asset.source),
            content_digest: asset.digest.clone(),
            installed_at: files::timestamp(),
        });
        snapshot.receipt.update(profile, slug, entry);
        let mut stdin = snapshot.receipt.bytes()?;
        let next_hash = files::sha256(&stdin);
        if let Some(encoded) = &encoded
            && !preserve
        {
            stdin.extend_from_slice(encoded);
            stdin.push(b'\n');
        }
        let operation = if preserve {
            "record"
        } else if asset.is_some() {
            "install"
        } else {
            "uninstall"
        };
        let args = [
            operation,
            slug,
            &snapshot.home,
            &snapshot.hash,
            &item.evidence,
            &next_hash,
            &archive_hash,
            asset.map_or("", |asset| asset.digest.as_str()),
        ];
        let stdout = remote::script(
            runner,
            host,
            "moshi-remote-skills-change",
            COMMIT,
            &args,
            Some(stdin),
        )
        .await?;
        match stdout.lines().last() {
            Some("MOSHI_SKILLS_OK") => return Ok(true),
            Some("MOSHI_SKILLS_CONFLICT") => continue,
            Some("MOSHI_SKILLS_BAD_ARCHIVE") => {
                return Err(files::malformed("remote skill archive integrity"));
            }
            _ => return Err(files::malformed("remote skill commit response")),
        }
    }
    Err(files::changed("Remote skill placement"))
}

const BLOCK: usize = 512;

/// Build an uncompressed ustar containing only regular files and directories.
fn pack_tar(files: &SkillTree) -> CoreResult<Vec<u8>> {
    let mut file_count = 0;
    let mut byte_count = 0;
    for (_, content) in files
        .iter()
        .filter(|(path, _)| !path.split('/').any(ignored))
    {
        file_count += 1;
        byte_count += content.len();
    }
    if file_count > super::MAX_SKILL_FILES || byte_count > super::MAX_SKILL_BYTES {
        return Err(files::malformed("remote skill archive size"));
    }
    let mut directories = BTreeSet::new();
    let mut archive = Vec::new();
    for path in files.keys().filter(|path| !path.split('/').any(ignored)) {
        if !is_skill_tree_path(path) {
            return Err(files::malformed("remote skill path"));
        }
        directories.extend(path.match_indices('/').map(|(at, _)| &path[..at]));
    }
    for directory in directories {
        append_header(&mut archive, directory, 0, true)?;
    }
    for (path, contents) in files
        .iter()
        .filter(|(path, _)| !path.split('/').any(ignored))
    {
        append_header(&mut archive, path, contents.len(), false)?;
        archive.extend_from_slice(contents);
        archive.resize(archive.len().next_multiple_of(BLOCK), 0);
    }
    archive.resize(archive.len() + 2 * BLOCK, 0);
    Ok(archive)
}

fn append_header(output: &mut Vec<u8>, path: &str, size: usize, directory: bool) -> CoreResult<()> {
    let mut header = [0u8; BLOCK];
    let name = if path.len() <= 100 {
        path
    } else {
        let split = path
            .match_indices('/')
            .map(|(at, _)| at)
            .filter(|at| *at <= 155 && path.len() - *at - 1 <= 100)
            .last()
            .ok_or_else(|| files::malformed("ustar skill path length"))?;
        header[345..345 + split].copy_from_slice(&path.as_bytes()[..split]);
        &path[split + 1..]
    };
    header[..name.len()].copy_from_slice(name.as_bytes());
    octal(&mut header[100..108], if directory { 0o700 } else { 0o600 });
    octal(&mut header[108..116], 0);
    octal(&mut header[116..124], 0);
    octal(&mut header[124..136], size);
    octal(&mut header[136..148], 0);
    header[148..156].fill(b' ');
    header[156] = if directory { b'5' } else { b'0' };
    header[257..265].copy_from_slice(b"ustar\x0000");
    let checksum = header.iter().map(|byte| usize::from(*byte)).sum();
    octal(&mut header[148..155], checksum);
    output.extend_from_slice(&header);
    Ok(())
}

fn octal(field: &mut [u8], value: usize) {
    let length = field.len() - 1;
    field[..length].copy_from_slice(format!("{value:0length$o}").as_bytes());
}
