use std::{collections::HashSet, fs, io, path::PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::{
    Error, Result, coded, files, now_ms,
    pr_distill::{PrDraftStatus, PrLessonMetadata},
    prefix,
    rawfiles::{maybe_whole_ms, whole_ms},
    re,
    redactor::Redactor,
};

use super::{
    CommitOutcome, Entry, EntryKind, KnowledgeRepo, SearchHit, entry_path, hash, normalize,
    project_segment, search_entries, slugify, string_list,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DraftRules {
    pub auto_draft_enabled: bool,
    pub filter_harness_noise: bool,
    pub skip_bot_sessions: bool,
    pub merge_pending_duplicates: bool,
    pub ignore_path_patterns: Vec<String>,
    pub ignore_title_prefixes: Vec<String>,
}

impl Default for DraftRules {
    fn default() -> Self {
        Self {
            auto_draft_enabled: true,
            filter_harness_noise: true,
            skip_bot_sessions: true,
            merge_pending_duplicates: true,
            ignore_path_patterns: vec!["/.orca/bots/".into(), "/.moshi/bots/".into()],
            ignore_title_prefixes: vec!["Look around".into()],
        }
    }
}

impl DraftRules {
    pub fn normalized(value: &Value) -> Self {
        let defaults = Self::default();
        let get = |key: &str, fallback| value[key].as_bool().unwrap_or(fallback);
        let patterns = |key: &str, fallback| {
            value[key]
                .as_array()
                .map(|_| clean_list(string_list(&value[key]), 30, 200))
                .unwrap_or(fallback)
        };
        Self {
            auto_draft_enabled: get("autoDraftEnabled", defaults.auto_draft_enabled),
            filter_harness_noise: get("filterHarnessNoise", defaults.filter_harness_noise),
            skip_bot_sessions: get("skipBotSessions", defaults.skip_bot_sessions),
            merge_pending_duplicates: get(
                "mergePendingDuplicates",
                defaults.merge_pending_duplicates,
            ),
            ignore_path_patterns: patterns("ignorePathPatterns", defaults.ignore_path_patterns),
            ignore_title_prefixes: patterns("ignoreTitlePrefixes", defaults.ignore_title_prefixes),
        }
    }

    pub fn ignored_bot(&self, title: &str, cwd: Option<&str>, project: Option<&str>) -> bool {
        self.skip_bot_sessions
            && ([cwd, project].into_iter().flatten().any(|path| {
                let path = format!("{}/", path.replace('\\', "/").to_lowercase());
                self.ignore_path_patterns.iter().any(|needle| {
                    let needle = needle.replace('\\', "/").to_lowercase();
                    !needle.is_empty()
                        && (path.contains(&needle)
                            || needle
                                .strip_suffix('/')
                                .is_some_and(|stem| !stem.is_empty() && path.contains(stem)))
                })
            }) || self.ignore_title_prefixes.iter().any(|needle| {
                !needle.trim().is_empty()
                    && title
                        .trim()
                        .to_lowercase()
                        .starts_with(&needle.trim().to_lowercase())
            }))
    }

    pub fn noise_failure(&self, command: &str, output: &str) -> bool {
        if !self.filter_harness_noise {
            return false;
        }
        let program = command
            .split_whitespace()
            .find(|token| !token.contains('='))
            .unwrap_or("")
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("");
        re!(r"(?i)\b(?:pretooluse|posttooluse)\b|\b(?:blocked|rejected|denied|disallowed)\s+by\s+(?:[^\n]{0,40}\b)?(?:hook|policy|sandbox|guard|user)\b|\bhook\s+(?:blocked|rejected|denied|disallowed)\b|\bread-only\s+(?:hook|sandbox|mode|policy)\b|\b(?:sandbox\s+(?:error|blocked|denied|restriction)|operation\s+not\s+permitted\s+in\s+sandbox)\b|\buser\s+(?:rejected|denied|cancelled)\s+(?:the\s+)?(?:tool|command|request)\b|\bdouble\s+quotes?\s+(?:are\s+)?(?:not\s+allowed|disallowed|forbidden)\b|禁止双引号|只读巡查|被\s*Hook\s*(?:拒绝|拦截)|沙箱(?:限制|拒绝)").is_match(output)
            || (matches!(program,"ls"|"cat"|"head"|"tail"|"cd"|"pwd"|"wc"|"stat"|"file"|"rg"|"grep"|"egrep"|"fgrep"|"find"|"fd"|"tree"|"which"|"whereis"|"echo"|"printf")
                && re!(r"(?i)\b(?:no such file or directory|cannot\s+(?:access|open)|no matches found|command not found|(?:unknown|unrecognized|invalid|illegal)\s+(?:option|flag)|unexpected eof while looking for matching|unterminated quoted string|syntax error near unexpected token|parse error near)\b").is_match(output))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PendingItem {
    pub id: String,
    pub kind: EntryKind,
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    #[serde(
        skip_serializing_if = "Option::is_none",
        deserialize_with = "maybe_whole_ms"
    )]
    pub target_updated_at: Option<i64>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub body: String,
    pub tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keywords: Option<Vec<String>>,
    pub hosts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub sources: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_signature: Option<String>,
    pub origin: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<PrDraftStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_lesson: Option<PrLessonMetadata>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposed_by: Option<String>,
    pub original_keys: Vec<String>,
    #[serde(deserialize_with = "whole_ms")]
    pub created_at: i64,
    #[serde(deserialize_with = "whole_ms")]
    pub updated_at: i64,
    #[serde(deserialize_with = "whole_revision")]
    pub revision: u64,
}

/// A draft without a usable revision starts at 1, see `PendingStore::get`.
fn whole_revision<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<u64, D::Error> {
    Ok(Value::deserialize(deserializer)?.as_u64().unwrap_or(0))
}

impl Default for PendingItem {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: EntryKind::Experience,
            action: "create".into(),
            target_id: None,
            target_updated_at: None,
            title: String::new(),
            name: None,
            body: String::new(),
            tags: Vec::new(),
            keywords: None,
            hosts: Vec::new(),
            project: None,
            sources: Vec::new(),
            signature: None,
            command_signature: None,
            origin: "mcp".into(),
            status: None,
            pr_lesson: None,
            proposed_by: None,
            original_keys: Vec::new(),
            created_at: 0,
            updated_at: 0,
            revision: 1,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct PendingEdits {
    pub title: Option<String>,
    pub body: Option<String>,
    pub tags: Option<Vec<String>>,
    pub keywords: Option<Vec<String>>,
    pub hosts: Option<Vec<String>>,
    pub project: Option<String>,
    pub name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ProposeResult {
    Added {
        item: Box<PendingItem>,
    },
    Duplicate {
        item: Box<PendingItem>,
        message: String,
    },
    Dismissed {
        message: String,
    },
    /// The workflow was published before.
    Exists {
        message: String,
    },
}

pub fn is_pending_id(id: &str) -> bool {
    id.len() == 36
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) || byte == b'-')
}

pub struct PendingStore {
    dir: PathBuf,
}

impl PendingStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn list(&self) -> Result<Vec<PendingItem>> {
        let path = files::inside(&self.dir, "items")?;
        let dir = match fs::read_dir(path) {
            Ok(dir) => dir,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.into()),
        };
        let mut items = Vec::new();
        for entry in dir {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let name = entry.file_name();
            if let Some(id) = name.to_str().and_then(|name| name.strip_suffix(".json")) {
                items.extend(self.get(id)?);
            }
        }
        items.sort_by(|a, b| b.created_at.cmp(&a.created_at).then(a.id.cmp(&b.id)));
        Ok(items)
    }

    pub fn get(&self, id: &str) -> Result<Option<PendingItem>> {
        if !is_pending_id(id) {
            return Ok(None);
        }
        let path = files::inside(&self.dir, &format!("items/{id}.json"))?;
        let bytes = match fs::read(path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        Ok(serde_json::from_slice::<PendingItem>(&bytes)
            .ok()
            .filter(|item| item.id == id)
            .map(|mut item| {
                item.revision = item.revision.max(1);
                item
            }))
    }

    pub fn add(&mut self, item: PendingItem, redactor: &Redactor) -> Result<ProposeResult> {
        self.add_with_sources(item, redactor, |_| Ok(false))
    }

    pub(crate) fn add_with_sources(
        &mut self,
        mut item: PendingItem,
        redactor: &Redactor,
        mut known: impl FnMut(&str) -> Result<bool>,
    ) -> Result<ProposeResult> {
        for source in &mut item.sources {
            if !known(source)? {
                *source = prefix(&redactor.redact(source), 400).into();
            }
        }
        sanitize(&mut item, redactor);
        validate(&item)?;
        let keys = dismissal_keys(&item);
        if self.dismissed()?.iter().any(|key| keys.contains(key)) {
            return Ok(ProposeResult::Dismissed {
                message: "This content was previously rejected".into(),
            });
        }
        let items = self.list()?;
        if let Some(mut existing) = items
            .iter()
            .find(|entry| {
                entry.kind == item.kind
                    && entry.action == item.action
                    && entry.target_id == item.target_id
                    && folded(entry.project.as_deref().unwrap_or(""))
                        == folded(item.project.as_deref().unwrap_or(""))
                    && dismissal_keys(entry)
                        .iter()
                        .chain(&entry.original_keys)
                        .any(|key| keys.contains(key))
            })
            .cloned()
        {
            let previous = (existing.sources.len(), existing.hosts.len());
            existing.sources = unique([existing.sources, item.sources].concat(), 50);
            existing.hosts = unique([existing.hosts, item.hosts].concat(), 50);
            if (existing.sources.len(), existing.hosts.len()) != previous {
                existing.updated_at = now_ms();
                self.write(&existing)?;
            }
            return Ok(ProposeResult::Duplicate {
                item: Box::new(existing),
                message: "This content is already pending review".into(),
            });
        }
        if items.len() >= 500 {
            return Err(coded(
                "queue_full",
                "The review queue is full. Review some drafts before submitting more.",
            ));
        }
        item.id = Uuid::new_v4().to_string();
        item.original_keys = keys;
        item.created_at = now_ms();
        item.updated_at = item.created_at;
        item.revision = 1;
        self.write(&item)?;
        Ok(ProposeResult::Added {
            item: Box::new(item),
        })
    }

    pub fn update(
        &mut self,
        id: &str,
        edits: PendingEdits,
        expected: Option<u64>,
        redactor: &Redactor,
    ) -> Result<PendingItem> {
        let mut item = self.require(id, expected)?;
        apply_edits(&mut item, edits, redactor)?;
        self.write(&item)?;
        Ok(item)
    }

    pub fn approve(
        &mut self,
        repo: &mut KnowledgeRepo,
        id: &str,
        edits: Option<PendingEdits>,
        expected: Option<u64>,
        redactor: &Redactor,
    ) -> Result<(Entry, CommitOutcome)> {
        if let Some(approved) = repo.committed_pending(id)? {
            self.remove(id)?;
            return Ok(approved);
        }
        let mut item = self.require(id, expected)?;
        let target = if item.action == "update" {
            let id = item.target_id.as_deref().unwrap_or("");
            let target = repo
                .get(id)?
                .filter(|entry| {
                    entry.kind == item.kind
                        && item
                            .target_updated_at
                            .map_or(entry.updated < item.created_at, |stamp| {
                                entry.updated == stamp
                            })
                })
                .ok_or_else(|| {
                    Error::Conflict("The target entry changed. Create a new draft.".into())
                })?;
            Some(target)
        } else {
            None
        };
        if let Some(edits) = edits {
            apply_edits(&mut item, edits, redactor)?;
            self.write(&item)?;
        }
        sanitize(&mut item, redactor);
        validate(&item)?;
        let time = now_ms();
        let mut entry = target.clone().unwrap_or_default();
        let project = item.project.or(entry.project);
        let name = if item.kind == EntryKind::Skill {
            entry
                .name
                .or_else(|| entry.id.strip_prefix("skills/").map(str::to_owned))
                .or_else(|| item.name.clone())
                .or_else(|| Some(slugify(&item.title, 40)))
        } else {
            None
        };
        if target.is_none() {
            entry.id = name.as_ref().map_or_else(
                || {
                    format!(
                        "experience/{}/{}",
                        project_segment(project.as_deref()),
                        slugify(&item.title, 60)
                    )
                },
                |name| format!("skills/{name}"),
            );
            entry.created = time;
        }
        entry.kind = item.kind;
        entry.path = entry_path(&entry.id);
        entry.title = item.title;
        entry.body = item.body;
        entry.project = project;
        entry.description = name.as_ref().map(|_| entry.title.clone());
        entry.name = name;
        if !item.tags.is_empty() {
            entry.tags = item.tags;
        }
        if let Some(keywords) = item.keywords {
            entry.keywords = if keywords.is_empty() {
                Vec::new()
            } else {
                clean_list([keywords, entry.keywords].concat(), 16, 120)
            };
        }
        entry.hosts = unique([entry.hosts, item.hosts].concat(), 50);
        entry.sources = unique(
            [entry.sources, item.sources]
                .concat()
                .into_iter()
                .map(|source| redactor.redact(&source))
                .collect(),
            50,
        );
        entry.signature = item.signature.or(entry.signature);
        entry.pr_lesson = item.pr_lesson.or(entry.pr_lesson);
        entry.proposed_by = item.proposed_by.or(entry.proposed_by);
        entry.status = "active".into();
        entry.updated = time.max(entry.updated.saturating_add(1));
        let outcome = repo.write(
            entry,
            target.is_none(),
            target.as_ref().map(|entry| entry.updated),
            Some(id),
        )?;
        self.remove(id)?;
        Ok(outcome)
    }

    pub fn reject(&mut self, id: &str, expected: Option<u64>) -> Result<PendingItem> {
        let item = self.require(id, expected)?;
        let mut keys = self.dismissed()?;
        for key in dismissal_keys(&item)
            .into_iter()
            .chain(item.original_keys.clone())
        {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
        if keys.len() > 5000 {
            keys.drain(..keys.len() - 5000);
        }
        let path = files::inside(&self.dir, "dismissed.json")?;
        files::write_atomic(&path, |file| {
            Ok(serde_json::to_writer(file, &json!({"keys":keys}))?)
        })?;
        self.remove(id)?;
        Ok(item)
    }

    pub fn remove(&mut self, id: &str) -> Result<()> {
        if is_pending_id(id) {
            files::remove(&files::inside(&self.dir, &format!("items/{id}.json"))?)?;
        }
        Ok(())
    }

    fn require(&self, id: &str, expected: Option<u64>) -> Result<PendingItem> {
        let item = self
            .get(id)?
            .ok_or_else(|| Error::NotFound("This pending draft is no longer available".into()))?;
        if expected.is_some_and(|revision| revision != item.revision) {
            return Err(Error::Conflict(
                "The draft revision changed. Reload and try again.".into(),
            ));
        }
        Ok(item)
    }

    fn write(&self, item: &PendingItem) -> Result<()> {
        let path = files::inside(&self.dir, &format!("items/{}.json", item.id))?;
        files::write_atomic(&path, |file| Ok(serde_json::to_writer_pretty(file, item)?))
    }

    fn dismissed(&self) -> Result<Vec<String>> {
        let path = files::inside(&self.dir, "dismissed.json")?;
        match fs::read(path) {
            Ok(bytes) => Ok(serde_json::from_slice::<Value>(&bytes)
                .ok()
                .map(|value| string_list(&value["keys"]))
                .unwrap_or_default()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error.into()),
        }
    }
}

pub struct KnowledgeSearch<'a> {
    pub kind: Option<EntryKind>,
    pub project: Option<&'a str>,
    pub limit: usize,
    pub include_pending: bool,
    pub include_mcp_pending: bool,
    /// Redact saved entries too, for readers that must not see what was committed by hand.
    pub redact_saved: bool,
    pub remote: bool,
}

pub fn search_knowledge(
    repo: &mut KnowledgeRepo,
    pending: &PendingStore,
    redactor: &Redactor,
    query: &str,
    search: KnowledgeSearch<'_>,
) -> Result<Vec<SearchHit>> {
    let limit = search.limit.clamp(1, 100);
    let filter = |kind| search.kind.is_none_or(|wanted| kind == wanted);
    let wanted =
        |entry: &&Entry| filter(entry.kind) && (!search.remote || entry.kind != EntryKind::Report);
    let saved = repo.list()?.iter().filter(wanted);
    let mut hits = if search.redact_saved {
        let clean: Vec<_> = saved
            .map(|entry| Entry {
                body: redactor.redact(&entry.body),
                ..entry.clone()
            })
            .collect();
        search_entries(&clean, query, search.project, limit)
    } else {
        search_entries(saved, query, search.project, limit)
    };
    if !search.include_pending
        || search.remote
        || hits.len() >= limit
        || search.kind == Some(EntryKind::Report)
    {
        return Ok(hits);
    }
    let mut items = pending.list()?;
    items.retain(|item| filter(item.kind) && (search.include_mcp_pending || item.origin != "mcp"));
    let entries: Vec<_> = items
        .iter_mut()
        .map(|item| {
            sanitize(item, redactor);
            Entry {
                id: format!("draft:{}", item.id),
                kind: item.kind,
                title: item.title.clone(),
                body: item.body.clone(),
                tags: item.tags.clone(),
                keywords: item.keywords.clone().unwrap_or_default(),
                project: item.project.clone(),
                name: item.name.clone(),
                updated: item.updated_at,
                ..Entry::default()
            }
        })
        .collect();
    let mut targets = HashSet::new();
    for mut hit in search_entries(&entries, query, search.project, entries.len()) {
        let Some(item) = items
            .iter()
            .find(|item| hit.id.strip_prefix("draft:") == Some(&item.id))
        else {
            continue;
        };
        if item.action == "update"
            && item
                .target_id
                .as_ref()
                .is_some_and(|id| !targets.insert(id))
        {
            continue;
        }
        hit.score *= 0.5;
        hit.is_pending = true;
        hit.pending_id = Some(item.id.clone());
        hit.pending_action = Some(item.action.clone());
        hit.target_id = item.target_id.clone();
        hits.push(hit);
        if hits.len() >= limit {
            break;
        }
    }
    Ok(hits)
}

pub(crate) fn sanitize(item: &mut PendingItem, redactor: &Redactor) {
    let redact = |value: &str, max| prefix(&redactor.redact(value), max).to_owned();
    item.title = redact(item.title.trim(), 200);
    item.body = redact(&item.body, 100_000);
    item.tags = clean_list(
        item.tags.iter().map(|tag| redactor.redact(tag)).collect(),
        12,
        40,
    );
    if let Some(keywords) = &item.keywords {
        let cleaned = clean_list(
            keywords
                .iter()
                .map(|keyword| redactor.redact(keyword))
                .filter(|value| !value.contains("[已脱敏:"))
                .collect(),
            16,
            120,
        );
        if !keywords.is_empty() && cleaned.is_empty() {
            item.keywords = None;
        } else {
            item.keywords = Some(cleaned);
        }
    }
    item.name = item
        .name
        .as_ref()
        .filter(|value| !value.trim().is_empty())
        .map(|value| slugify(&redactor.redact(value), 40));
    item.project = item
        .project
        .as_ref()
        .filter(|value| !value.trim().is_empty())
        .map(|value| redact(value.trim(), 500));
    item.proposed_by = item.proposed_by.as_ref().map(|value| redact(value, 200));
    if let Some(lesson) = &mut item.pr_lesson {
        lesson.summary = redact(&lesson.summary, 2_000);
        lesson.file_globs = lesson
            .file_globs
            .iter()
            .map(|path| redact(path, 1_000))
            .collect();
    }
    item.hosts = unique(
        item.hosts.iter().map(|value| redact(value, 200)).collect(),
        50,
    );
    item.sources = unique(std::mem::take(&mut item.sources), 50);
}

fn validate(item: &PendingItem) -> Result<()> {
    if item.kind == EntryKind::Report
        || item.title.trim().is_empty()
        || item.body.trim().is_empty()
        || !matches!(item.action.as_str(), "create" | "update")
        || item.action == "update"
            && item
                .target_id
                .as_deref()
                .is_none_or(|id| !super::safe_id(id))
    {
        return Err(Error::Invalid(
            "A lesson or skill requires a title, body and valid review action".into(),
        ));
    }
    Ok(())
}

fn apply_edits(item: &mut PendingItem, edits: PendingEdits, redactor: &Redactor) -> Result<()> {
    if let Some(title) = edits.title {
        item.title = title;
    }
    if let Some(body) = edits.body {
        item.body = body;
    }
    if let Some(tags) = edits.tags {
        item.tags = tags;
    }
    let old_keywords = item.keywords.clone();
    let replace_keywords = edits
        .keywords
        .as_ref()
        .is_some_and(|keywords| !keywords.is_empty());
    if let Some(keywords) = edits.keywords {
        item.keywords = Some(keywords);
    }
    if let Some(hosts) = edits.hosts {
        item.hosts = hosts;
    }
    if let Some(project) = edits.project {
        item.project = Some(project);
    }
    if let Some(name) = edits.name {
        item.name = Some(name);
    }
    sanitize(item, redactor);
    if replace_keywords && item.keywords.is_none() {
        item.keywords = old_keywords;
    }
    validate(item)?;
    item.updated_at = now_ms();
    item.revision = item.revision.saturating_add(1);
    Ok(())
}

fn clean_list(values: Vec<String>, max: usize, length: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .map(|value| {
            prefix(
                &value.split_whitespace().collect::<Vec<_>>().join(" "),
                length,
            )
            .into()
        })
        .filter(|value: &String| !value.is_empty() && seen.insert(normalize(value)))
        .take(max)
        .collect()
}

fn unique(values: Vec<String>, max: usize) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .filter(|item| !item.is_empty() && seen.insert(item.clone()))
        .take(max)
        .collect()
}

fn folded(text: &str) -> String {
    normalize(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn dismissal_keys(item: &PendingItem) -> Vec<String> {
    if item.pr_lesson.is_some()
        && let Some(signature) = &item.signature
    {
        return vec![hash(&format!(
            "pr-review:{}:{signature}",
            item.project.as_deref().unwrap_or_default()
        ))];
    }
    let mut keys = vec![
        hash(&format!("body:{}", folded(&item.body))),
        hash(&format!(
            "title:{}:{}",
            item.kind.as_str(),
            folded(&item.title)
        )),
    ];
    if let Some(signature) = &item.signature {
        keys.push(hash(&format!("signature:{signature}")));
    }
    if let Some(name) = item.name.as_ref().filter(|_| item.kind == EntryKind::Skill) {
        keys.push(hash(&format!("skill-name:{}", folded(name))));
    }
    keys
}

impl PendingStore {
    pub(crate) fn merge_sources(
        &mut self,
        id: &str,
        sources: &[String],
        hosts: &[String],
    ) -> Result<Option<PendingItem>> {
        let Some(mut item) = self.get(id)? else {
            return Ok(None);
        };
        item.sources = unique(
            item.sources
                .into_iter()
                .chain(sources.iter().cloned())
                .collect(),
            50,
        );
        item.hosts = unique(
            item.hosts
                .into_iter()
                .chain(hosts.iter().cloned())
                .collect(),
            50,
        );
        item.updated_at = now_ms();
        self.write(&item)?;
        Ok(Some(item))
    }

    pub(crate) fn dismissed_signature(&self, signature: &str) -> Result<bool> {
        Ok(self
            .dismissed()?
            .contains(&hash(&format!("signature:{signature}"))))
    }
}
