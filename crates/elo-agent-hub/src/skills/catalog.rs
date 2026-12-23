use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use walkdir::WalkDir;

use crate::files::{self, TEXT_LIMIT};

use super::{
    MAX_LOCAL_SKILL_BYTES, MAX_LOCAL_SKILL_FILES, ignored, is_skill_slug, is_skill_tree_path,
    validate_slug,
};

pub type SkillTree = BTreeMap<String, Vec<u8>>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum SkillSource {
    Builtin {
        plugin_key: String,
    },
    KbEntry {
        entry_id: String,
    },
    // Electron owns the upstream metadata. Preserve it when rewriting a shared receipt.
    Managed {
        upstream: BTreeMap<String, serde_json::Value>,
    },
}

impl SkillSource {
    pub(super) fn same_owner(&self, other: &Self) -> bool {
        // The enclosing profile and slug identify a managed skill across upstream updates.
        matches!((self, other), (Self::Managed { .. }, Self::Managed { .. })) || self == other
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillAsset {
    pub slug: String,
    pub name: String,
    pub name_en: String,
    pub description: String,
    pub description_en: String,
    pub source: SkillSource,
    pub requires_tools: Vec<String>,
    pub remote_supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_snippet: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposed_by: Option<String>,
    pub digest: String,
    #[serde(skip)]
    pub requires_write: bool,
    #[serde(skip)]
    pub files: Arc<SkillTree>,
}

impl SkillAsset {
    pub fn from_tree(
        slug: impl Into<String>,
        source: SkillSource,
        tree: SkillTree,
    ) -> CoreResult<Self> {
        let slug = slug.into();
        let content = tree
            .get("SKILL.md")
            .ok_or_else(|| files::malformed("skill without SKILL.md"))?;
        let text = std::str::from_utf8(content)
            .map_err(|_| files::malformed("SKILL.md encoding"))?
            .replace("\r\n", "\n");
        let (meta, body) = front_matter(&text);
        let name = meta
            .get("name")
            .filter(|name| !name.is_empty())
            .cloned()
            .unwrap_or_else(|| slug.clone());
        let description = meta.get("description").cloned().unwrap_or_default();
        let asset = Self {
            slug,
            name_en: name.clone(),
            name,
            description_en: description.clone(),
            description,
            source,
            requires_tools: Vec::new(),
            remote_supported: true,
            preview_snippet: meta
                .get("kind")
                .is_some_and(|kind| kind == "skill")
                .then(|| body.trim().chars().take(600).collect()),
            proposed_by: meta
                .get("proposed_by")
                .or_else(|| meta.get("proposedBy"))
                .cloned(),
            digest: compute_skill_digest(&tree),
            requires_write: false,
            files: Arc::new(tree),
        };
        asset.validate()?;
        Ok(asset)
    }

    pub(super) fn validate(&self) -> CoreResult<()> {
        validate_slug(&self.slug)?;
        validate_tree(&self.files)?;
        if compute_skill_digest(&self.files) != self.digest {
            return Err(files::malformed("skill provenance digest"));
        }
        Ok(())
    }
}

pub fn compute_skill_digest(tree: &SkillTree) -> String {
    let mut hash = Sha256::new();
    let mut entries: Vec<_> = tree
        .iter()
        .filter(|(key, _)| !key.split('/').any(ignored))
        .collect();
    // Existing receipts sort JavaScript strings by UTF-16 code units.
    entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    for (path, content) in entries {
        hash.update(path);
        hash.update([0]);
        hash.update(files::sha256(content));
    }
    hex::encode(hash.finalize())
}

fn validate_tree(tree: &SkillTree) -> CoreResult<()> {
    if !tree.contains_key("SKILL.md") {
        return Err(files::malformed("skill without SKILL.md"));
    }
    let mut visible = 0;
    let mut bytes = 0usize;
    let mut portable = BTreeMap::new();
    for (path, data) in tree {
        if !is_skill_tree_path(path) || path.len() > 4096 {
            return Err(files::malformed("skill tree path"));
        }
        if path.split('/').any(ignored) {
            continue;
        }
        visible += 1;
        bytes = bytes.saturating_add(data.len());
        if visible > MAX_LOCAL_SKILL_FILES || bytes > MAX_LOCAL_SKILL_BYTES {
            return Err(files::malformed("skill tree size"));
        }
        for prefix in path
            .match_indices('/')
            .map(|(offset, _)| &path[..offset])
            .chain(std::iter::once(path.as_str()))
        {
            if portable
                .insert(prefix.to_lowercase(), prefix)
                .is_some_and(|old| old != prefix)
                || (prefix != path && tree.contains_key(prefix))
            {
                return Err(files::malformed(
                    "overlapping or case-conflicting skill paths",
                ));
            }
        }
    }
    Ok(())
}

pub fn read_skill_tree(root: &Path) -> CoreResult<SkillTree> {
    read_bounded(root, MAX_LOCAL_SKILL_FILES, MAX_LOCAL_SKILL_BYTES)
}

pub(super) fn read_bounded(
    root: &Path,
    max_files: usize,
    max_bytes: usize,
) -> CoreResult<SkillTree> {
    if !files::metadata(root)?.is_some_and(|info| info.is_dir()) {
        return Err(CoreError::forbidden(
            "Skill root must be a regular directory",
        ));
    }
    let mut tree = BTreeMap::new();
    let mut remaining = max_bytes;
    for item in WalkDir::new(root)
        .min_depth(1)
        .max_depth(65)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| entry.file_name().to_str().is_none_or(|part| !ignored(part)))
    {
        let item =
            item.map_err(|_| CoreError::new(ErrorCode::IoError, "Cannot read skill tree"))?;
        let path = item
            .path()
            .strip_prefix(root)
            .map_err(|_| files::malformed("skill tree root"))?;
        let key = path
            .iter()
            .map(|part| {
                part.to_str()
                    .ok_or_else(|| files::malformed("skill path encoding"))
            })
            .collect::<CoreResult<Vec<_>>>()?
            .join("/");
        if !is_skill_tree_path(&key) || item.depth() == 65 {
            return Err(files::malformed("skill tree path"));
        }
        if item.file_type().is_dir() {
            continue;
        }
        if !item.file_type().is_file() {
            return Err(CoreError::forbidden(
                "Skill tree contains a symlink or a special file",
            ));
        }
        if tree.len() >= max_files {
            return Err(files::malformed("skill file count"));
        }
        let checked = files::checked_path(root, path, false)?;
        let bytes = files::snapshot(&checked, remaining)?
            .ok_or_else(|| files::changed("Skill file"))?
            .bytes;
        remaining -= bytes.len();
        tree.insert(key, bytes);
    }
    validate_tree(&tree)?;
    Ok(tree)
}

/// Scan an explicitly configured directory of bundled skill folders.
pub fn discover_skills(root: &Path, plugin_key: &str) -> CoreResult<Vec<SkillAsset>> {
    if !files::metadata(root)?.is_some_and(|entry| entry.is_dir()) {
        return Err(CoreError::forbidden(
            "Skill catalog root must be a regular directory",
        ));
    }
    let mut assets = BTreeMap::new();
    for child in fs::read_dir(root).map_err(files::io_error)? {
        let child = child.map_err(files::io_error)?;
        let name = child.file_name();
        let Some(slug) = name.to_str().filter(|slug| is_skill_slug(slug)) else {
            continue;
        };
        let path = child.path();
        let child_type = child.file_type().map_err(files::io_error)?;
        if child_type.is_symlink() {
            return Err(CoreError::forbidden("Skill catalog contains a symlink"));
        }
        if child_type.is_dir() && files::metadata(&path.join("SKILL.md"))?.is_some() {
            let source = SkillSource::Builtin {
                plugin_key: plugin_key.to_owned(),
            };
            assets.insert(
                slug.to_owned(),
                SkillAsset::from_tree(slug, source, read_skill_tree(&path)?)?,
            );
        }
    }
    Ok(assets.into_values().collect())
}

#[derive(Debug, Clone, Default)]
pub struct SkillCatalog {
    /// Each plugin root contains its configured moshi-plugin.json manifest.
    pub plugin_roots: BTreeMap<String, PathBuf>,
    /// Additional explicitly configured skill directories, keyed by their source.
    pub bundled_roots: BTreeMap<String, PathBuf>,
    pub knowledge_skills_directory: Option<PathBuf>,
}

#[derive(Deserialize)]
struct PluginManifest {
    contributes: PluginContributions,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginContributions {
    #[serde(default)]
    skills: Vec<PluginSkill>,
    #[serde(default)]
    mcp_tools: Vec<PluginTool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginSkill {
    slug: String,
    path: String,
    name: String,
    name_en: Option<String>,
    description: String,
    description_en: Option<String>,
    #[serde(default)]
    requires_tools: Vec<String>,
    #[serde(default)]
    remote_supported: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginTool {
    name: String,
    #[serde(default)]
    read_only: bool,
}

impl SkillCatalog {
    pub fn list(&self) -> CoreResult<Vec<SkillAsset>> {
        let mut assets = BTreeMap::new();
        let mut reserved = BTreeSet::new();
        for (key, root) in &self.plugin_roots {
            let root = fs::canonicalize(root).map_err(files::io_error)?;
            let snapshot = files::snapshot(&root.join("moshi-plugin.json"), TEXT_LIMIT)?
                .ok_or_else(|| CoreError::not_found("Skill plugin manifest is missing"))?;
            let manifest: PluginManifest = serde_json::from_slice(&snapshot.bytes)
                .map_err(|_| files::malformed("skill plugin manifest"))?;
            let write_tools: HashSet<_> = manifest
                .contributes
                .mcp_tools
                .iter()
                .filter(|tool| !tool.read_only)
                .map(|tool| &tool.name)
                .collect();
            for skill in manifest.contributes.skills {
                if !reserved.insert(skill.slug.clone()) {
                    return Err(files::malformed("duplicate bundled skill slug"));
                }
                let asset = || {
                    validate_slug(&skill.slug)?;
                    if !is_skill_tree_path(&skill.path) {
                        return Err(files::malformed("bundled skill path"));
                    }
                    let path = files::checked_path(&root, Path::new(&skill.path), false)?;
                    let mut asset = SkillAsset::from_tree(
                        &skill.slug,
                        SkillSource::Builtin {
                            plugin_key: key.clone(),
                        },
                        read_skill_tree(&path)?,
                    )?;
                    asset.name_en = skill.name_en.unwrap_or_else(|| skill.name.clone());
                    asset.name = skill.name;
                    asset.description_en = skill
                        .description_en
                        .unwrap_or_else(|| skill.description.clone());
                    asset.description = skill.description;
                    asset.remote_supported = skill.remote_supported;
                    asset.requires_write = skill
                        .requires_tools
                        .iter()
                        .any(|name| write_tools.contains(name));
                    asset.requires_tools = skill.requires_tools;
                    Ok::<_, CoreError>(asset)
                };
                match asset() {
                    Ok(asset) => {
                        assets.insert(asset.slug.clone(), asset);
                    }
                    Err(error) => {
                        tracing::warn!(plugin = key, %error, "Skipping invalid bundled skill")
                    }
                }
            }
        }
        for (key, root) in &self.bundled_roots {
            for asset in discover_skills(root, key)? {
                if !reserved.insert(asset.slug.clone()) {
                    return Err(files::malformed("duplicate bundled skill slug"));
                }
                assets.insert(asset.slug.clone(), asset);
            }
        }
        if let Some(root) = &self.knowledge_skills_directory {
            for asset in approved_assets(root, &mut reserved)? {
                assets.insert(asset.slug.clone(), asset);
            }
        }
        Ok(assets.into_values().collect())
    }
}

fn front_matter(text: &str) -> (BTreeMap<String, String>, &str) {
    let parsed = text.strip_prefix("---\n").and_then(|rest| {
        let (header, body) = rest.split_once("\n---")?;
        let body = body
            .strip_prefix('\n')
            .or_else(|| body.is_empty().then_some(body))?;
        Some((header, body))
    });
    let Some((header, body)) = parsed else {
        return (BTreeMap::new(), text);
    };
    let metadata = header
        .lines()
        .filter_map(|line| {
            let (key, raw) = line.split_once(':')?;
            if key.is_empty()
                || !key
                    .bytes()
                    .all(|ch| ch.is_ascii_alphanumeric() || b"_-".contains(&ch))
            {
                return None;
            }
            let raw = raw.trim();
            let value = serde_json::from_str::<String>(raw)
                .unwrap_or_else(|_| raw.trim_matches(['"', '\'']).to_owned());
            Some((key.to_owned(), value))
        })
        .collect();
    (metadata, body)
}

fn read_approved(root: &Path) -> CoreResult<BTreeMap<String, Vec<u8>>> {
    let repository = root
        .parent()
        .ok_or_else(|| files::malformed("knowledge skills directory"))?;
    let folder = root
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| is_skill_tree_path(name))
        .ok_or_else(|| files::malformed("knowledge skills directory"))?;
    let mut entries = BTreeMap::new();
    if files::metadata(&repository.join(".git"))?.is_some() {
        let git = |args: &[&str]| {
            Command::new("git")
                .arg("-C")
                .arg(repository)
                .args(args)
                .output()
                .map_err(files::io_error)
        };
        let head = git(&["rev-parse", "--verify", "--quiet", "HEAD"])?;
        if !head.status.success() {
            if head.status.code() == Some(1) && head.stderr.is_empty() {
                return Ok(entries);
            }
            return Err(CoreError::new(
                ErrorCode::IoError,
                "Cannot read committed knowledge skill tree",
            ));
        }
        let hash = std::str::from_utf8(&head.stdout)
            .map_err(|_| files::malformed("Git revision"))?
            .trim();
        let listing = git(&["ls-tree", "-rlz", hash, "--", &format!("{folder}/")])?;
        if !listing.status.success() {
            return Err(CoreError::new(
                ErrorCode::IoError,
                "Cannot list committed knowledge skills",
            ));
        }
        for line in listing
            .stdout
            .split(|ch| *ch == 0)
            .filter_map(|line| std::str::from_utf8(line).ok())
        {
            let Some((info, path)) = line.split_once('\t') else {
                continue;
            };
            let Some(name) = path
                .strip_prefix(&format!("{folder}/"))
                .filter(|path| approved_name(path))
            else {
                continue;
            };
            let fields: Vec<_> = info.split_ascii_whitespace().collect();
            if let [mode, "blob", oid, size] = fields.as_slice()
                && matches!(*mode, "100644" | "100755")
                && size
                    .parse::<usize>()
                    .is_ok_and(|size| size <= 2 * 1024 * 1024)
            {
                let blob = git(&["cat-file", "blob", oid])?;
                if !blob.status.success() {
                    return Err(CoreError::new(
                        ErrorCode::IoError,
                        "Cannot read committed knowledge skill",
                    ));
                }
                entries.insert(name.to_owned(), blob.stdout);
            }
        }
    } else if let Some(info) = files::metadata(root)? {
        if !info.is_dir() {
            return Err(CoreError::forbidden(
                "Knowledge skill catalog must be a real directory",
            ));
        }
        for entry in fs::read_dir(root).map_err(files::io_error)? {
            let entry = entry.map_err(files::io_error)?;
            let Some(name) = entry
                .file_name()
                .into_string()
                .ok()
                .filter(|name| is_skill_tree_path(name))
            else {
                continue;
            };
            let kind = entry.file_type().map_err(files::io_error)?;
            let key = if kind.is_dir() {
                format!("{name}/SKILL.md")
            } else if kind.is_file() {
                name
            } else {
                continue;
            };
            if approved_name(&key) {
                let path = files::checked_path(root, Path::new(&key), false)?;
                if let Some(snapshot) = files::snapshot(&path, 2 * 1024 * 1024)? {
                    entries.insert(key, snapshot.bytes);
                }
            }
        }
    }
    Ok(entries)
}

fn approved_name(path: &str) -> bool {
    !path.starts_with('.')
        && is_skill_tree_path(path)
        && path
            .split_once('/')
            .map_or_else(|| path.ends_with(".md"), |(_, end)| end == "SKILL.md")
}

fn approved_assets(root: &Path, reserved: &mut BTreeSet<String>) -> CoreResult<Vec<SkillAsset>> {
    let mut assets = Vec::new();
    let mut seen = BTreeSet::new();
    for (name, contents) in read_approved(root)? {
        let Ok(text) = String::from_utf8(contents) else {
            continue;
        };
        let text = text.replace("\r\n", "\n");
        let (meta, body) = front_matter(&text);
        let nested = name.ends_with("/SKILL.md");
        let workflow = meta
            .get("status")
            .map(String::as_str)
            .or(nested.then_some("active"));
        if !matches!(workflow, Some("active" | "approved"))
            || meta.get("kind").is_some_and(|kind| kind != "skill")
            || body.trim().is_empty()
        {
            continue;
        }
        let stem = name
            .strip_suffix("/SKILL.md")
            .or_else(|| name.strip_suffix(".md"))
            .unwrap_or(&name);
        let default_id = format!("skills/{}", if nested { stem } else { &name });
        let id = if nested {
            &default_id
        } else {
            meta.get("id")
                .filter(|id| !id.is_empty())
                .unwrap_or(&default_id)
        };
        let normalized_id = if id.contains('/') {
            id.clone()
        } else {
            format!("skills/{id}")
        };
        if !normalized_id.starts_with("skills/")
            || !is_skill_tree_path(&normalized_id)
            || !seen.insert(id.clone())
        {
            continue;
        }
        let declared = id.rsplit('/').next().unwrap_or(&name);
        let normalized: String = declared
            .to_ascii_lowercase()
            .chars()
            .map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' })
            .collect();
        let mut base = normalized
            .split('-')
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        base.truncate(64);
        if base.is_empty() {
            base = format!("skill-{}", &files::sha256(id)[..12]);
        }
        if base.starts_with("kb-") || !is_skill_slug(&base) {
            base = format!("custom-{base}");
            base.truncate(64);
        }
        let mut slug = base.trim_end_matches('-').to_owned();
        for attempt in 0.. {
            if reserved.insert(slug.clone()) {
                break;
            }
            slug = format!(
                "{}-{}",
                base[..base.len().min(51)].trim_end_matches('-'),
                &files::sha256(format!("{id}\0{attempt}"))[..12]
            );
        }
        let title = meta.get("title").map(String::as_str).unwrap_or(stem);
        let description = meta
            .get("description")
            .map(String::as_str)
            .unwrap_or(title)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let description: String = description.chars().take(1024).collect();
        let markdown = format!(
            "---\nname: {slug}\ndescription: {}\n---\n\n{}\n",
            serde_json::json!(description),
            body.trim()
        );
        let mut asset = SkillAsset::from_tree(
            slug,
            SkillSource::KbEntry {
                entry_id: id.clone(),
            },
            BTreeMap::from([("SKILL.md".into(), markdown.into_bytes())]),
        )?;
        asset.name = meta
            .get("name")
            .cloned()
            .unwrap_or_else(|| title.to_owned());
        asset.name_en = asset.name.clone();
        asset.preview_snippet = Some(body.trim().chars().take(600).collect());
        asset.proposed_by = meta
            .get("proposed_by")
            .or_else(|| meta.get("proposedBy"))
            .cloned();
        assets.push(asset);
    }
    Ok(assets)
}
