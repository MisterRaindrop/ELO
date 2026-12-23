//! Persistent PR review state using the desktop service's JSON formats.
use std::{collections::BTreeMap, path::Path, sync::LazyLock};

use elo_protocol::error::{CoreError, CoreResult};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::OffsetDateTime;

use crate::{JsonStateFile, rpc_params, rpc_value, state_id};

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
const MAX_REPOS: usize = 100;
const MAX_FILES_PER_REPO: usize = 500;
const MAX_GUIDES: usize = 60;
const MAX_WATCH_EVENTS: usize = 100;
const MAX_DEDUPE_KEYS: usize = 300;
const DEFAULT_POLL_MS: u64 = 60_000;
const DEFAULT_COOLDOWN_MS: u64 = 120_000;
const DEFAULT_MAX_AUTO_RUNS: u64 = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LineOrigin {
    Ai,
    Human,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineAttributionRange {
    pub start_line: i64,
    pub end_line: i64,
    pub origin: LineOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub updated_at: String,
}

impl LineAttributionRange {
    fn with_lines(&self, start_line: i64, end_line: i64) -> Self {
        Self {
            start_line,
            end_line,
            ..self.clone()
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HumanEditedRange {
    pub start_line: i64,
    pub end_line: i64,
    #[serde(default, deserialize_with = "optional_safe_integer")]
    pub line_delta: Option<i64>,
}

fn optional_safe_integer<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<i64>, D::Error> {
    Ok(Value::deserialize(deserializer)?
        .as_f64()
        .filter(|number| number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER as f64)
        .map(|number| number as i64))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLineAttribution {
    pub relative_path: String,
    pub ranges: Vec<LineAttributionRange>,
    pub ai_lines: u64,
    pub human_lines: u64,
    pub ai_ratio: f64,
    pub updated_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoAttributionSnapshot {
    pub host_id: String,
    pub repository_path: String,
    pub files: BTreeMap<String, FileLineAttribution>,
    pub ai_lines: u64,
    pub human_lines: u64,
    pub ai_ratio: f64,
    pub updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiFileEdit {
    pub path: String,
    pub previous_path: Option<String>,
    pub patch: String,
}

#[derive(Default)]
pub struct LineAttributionMeta {
    pub agent: Option<String>,
    pub session_id: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DiffHunk {
    pub old_start: i64,
    pub old_count: i64,
    pub new_start: i64,
    pub new_count: i64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredRepo {
    host_id: String,
    repository_path: String,
    files: BTreeMap<String, Vec<LineAttributionRange>>,
    updated_at: String,
}

#[derive(Serialize, Deserialize)]
struct AttributionFile {
    version: u8,
    repos: BTreeMap<String, StoredRepo>,
}

impl Default for AttributionFile {
    fn default() -> Self {
        Self {
            version: 1,
            repos: BTreeMap::new(),
        }
    }
}

fn hunk_header(line: &str) -> Option<DiffHunk> {
    static HEADER: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").unwrap());
    let fields = HEADER.captures(line)?;
    let number = |index, fallback| {
        let value = fields
            .get(index)
            .map_or(Some(fallback), |m| m.as_str().parse::<i64>().ok())?;
        (value <= MAX_SAFE_INTEGER).then_some(value)
    };
    Some(DiffHunk {
        old_start: number(1, 0)?,
        old_count: number(2, 1)?,
        new_start: number(3, 0)?,
        new_count: number(4, 1)?,
    })
}

/// Returns changed blocks in old-file coordinates, excluding context lines.
pub fn parse_unified_diff_hunks(patch: &str) -> Vec<DiffHunk> {
    let mut hunks = Vec::new();
    let mut lines = patch.lines().peekable();
    while let Some(line) = lines.next() {
        let Some(header) = hunk_header(line) else {
            continue;
        };
        let (mut old, mut new) = (header.old_start, header.new_start);
        let mut block: Option<DiffHunk> = None;
        let mut has_body = false;
        while let Some(&line) = lines.peek() {
            if line.starts_with("diff --git ")
                || line.starts_with("@@ ")
                || (old - header.old_start >= header.old_count
                    && new - header.new_start >= header.new_count)
            {
                break;
            }
            lines.next();
            match line.as_bytes().first() {
                Some(b' ') => {
                    has_body = true;
                    flush_block(&mut block, header.old_count, &mut hunks);
                    old += 1;
                    new += 1;
                }
                Some(b'-' | b'+') => {
                    has_body = true;
                    let block = block.get_or_insert(DiffHunk {
                        old_start: old,
                        old_count: 0,
                        new_start: new,
                        new_count: 0,
                    });
                    if line.starts_with('-') {
                        block.old_count += 1;
                        old += 1;
                    } else {
                        block.new_count += 1;
                        new += 1;
                    }
                }
                _ => {}
            }
        }
        flush_block(&mut block, header.old_count, &mut hunks);
        if !has_body && (header.old_count != 0 || header.new_count != 0) {
            hunks.push(header);
        }
    }
    hunks.sort_by_key(|hunk| (hunk.old_start, hunk.new_start));
    hunks
}

fn flush_block(block: &mut Option<DiffHunk>, header_old_count: i64, hunks: &mut Vec<DiffHunk>) {
    if let Some(mut block) = block.take() {
        if block.old_count == 0 && header_old_count > 0 {
            // Git's zero-length old ranges are anchored after this old line.
            block.old_start = (block.old_start - 1).max(0);
        }
        hunks.push(block);
    }
}

fn valid_range(start: i64, end: i64) -> bool {
    start >= 1 && end >= start && end <= MAX_SAFE_INTEGER
}

fn normalize_ranges(mut ranges: Vec<LineAttributionRange>) -> Vec<LineAttributionRange> {
    ranges.retain(|range| valid_range(range.start_line, range.end_line));
    ranges.sort_by_key(|range| (range.start_line, range.end_line));
    let mut merged: Vec<LineAttributionRange> = Vec::new();
    for range in ranges {
        if let Some(previous) = merged.last_mut()
            && range.start_line <= previous.end_line + 1
            && range.origin == previous.origin
            && range.agent == previous.agent
            && range.session_id == previous.session_id
        {
            previous.end_line = previous.end_line.max(range.end_line);
            if range.updated_at > previous.updated_at {
                previous.updated_at = range.updated_at;
            }
        } else {
            merged.push(range);
        }
    }
    merged
}

fn apply_hunks(
    existing: &[LineAttributionRange],
    hunks: &[DiffHunk],
    replacement: &LineAttributionRange,
) -> Vec<LineAttributionRange> {
    let mut ranges = Vec::new();
    for range in existing {
        let mut start = range.start_line;
        let mut delta = 0i64;
        for hunk in hunks {
            if start > range.end_line {
                break;
            }
            let (before, after) = if hunk.old_count == 0 {
                (hunk.old_start, hunk.old_start + 1)
            } else {
                (hunk.old_start - 1, hunk.old_start + hunk.old_count)
            };
            if start <= before {
                ranges.push(range.with_lines(
                    start.saturating_add(delta),
                    range.end_line.min(before).saturating_add(delta),
                ));
            }
            start = start.max(after);
            delta = delta.saturating_add(hunk.new_count - hunk.old_count);
        }
        if start <= range.end_line {
            ranges.push(range.with_lines(
                start.saturating_add(delta),
                range.end_line.saturating_add(delta),
            ));
        }
    }
    ranges.extend(
        hunks.iter().filter(|hunk| hunk.new_count > 0).map(|hunk| {
            replacement.with_lines(hunk.new_start, hunk.new_start + hunk.new_count - 1)
        }),
    );
    normalize_ranges(ranges)
}

fn normalize_repo(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let normalized = normalized.trim_end_matches('/');
    if normalized.is_empty() {
        "/".into()
    } else {
        normalized.into()
    }
}

fn normalize_relative(path: &str) -> Option<String> {
    let path = path.replace('\\', "/");
    let path = path.trim_start_matches('/');
    if path.contains('\0') || path.split('/').any(|part| part == "..") {
        return None;
    }
    let normalized = path
        .split('/')
        .filter(|part| !matches!(*part, "." | ""))
        .collect::<Vec<_>>()
        .join("/");
    (!normalized.is_empty()).then_some(normalized)
}

fn repo_key(host: &str, repo: &str) -> String {
    json!([host, normalize_repo(repo)]).to_string()
}

fn ratio(ai: u64, human: u64) -> f64 {
    let total = ai as f64 + human as f64;
    if total == 0.0 { 0.0 } else { ai as f64 / total }
}

fn summarize_file(
    path: String,
    ranges: Vec<LineAttributionRange>,
    updated_at: &str,
) -> FileLineAttribution {
    let ranges = normalize_ranges(ranges);
    let (mut ai_lines, mut human_lines) = (0u64, 0u64);
    let mut latest = updated_at;
    for range in &ranges {
        let count = (range.end_line - range.start_line + 1) as u64;
        match range.origin {
            LineOrigin::Ai => ai_lines = ai_lines.saturating_add(count),
            LineOrigin::Human => human_lines = human_lines.saturating_add(count),
        }
        latest = latest.max(&range.updated_at);
    }
    let updated_at = latest.into();
    FileLineAttribution {
        relative_path: path,
        ranges,
        ai_lines,
        human_lines,
        ai_ratio: ratio(ai_lines, human_lines),
        updated_at,
    }
}

fn summarize_repo(host: &str, path: &str, repo: Option<StoredRepo>) -> RepoAttributionSnapshot {
    let mut updated_at = utc_timestamp(OffsetDateTime::now_utc());
    let (mut ai_lines, mut human_lines) = (0u64, 0u64);
    let mut files = BTreeMap::new();
    if let Some(repo) = repo {
        updated_at = repo.updated_at;
        for (path, ranges) in repo.files {
            let file = summarize_file(path.clone(), ranges, &updated_at);
            if file.ranges.is_empty() {
                continue;
            }
            ai_lines = ai_lines.saturating_add(file.ai_lines);
            human_lines = human_lines.saturating_add(file.human_lines);
            files.insert(path, file);
        }
    }
    RepoAttributionSnapshot {
        host_id: host.into(),
        repository_path: normalize_repo(path),
        files,
        ai_lines,
        human_lines,
        ai_ratio: ratio(ai_lines, human_lines),
        updated_at,
    }
}

fn utc_timestamp(now: OffsetDateTime) -> String {
    // JavaScript's toISOString always uses UTC and three fractional digits.
    let utc = now.to_offset(time::UtcOffset::UTC);
    format!(
        "{}T{:02}:{:02}:{:02}.{:03}Z",
        utc.date(),
        utc.hour(),
        utc.minute(),
        utc.second(),
        utc.millisecond()
    )
}

fn prune_oldest<T>(map: &mut BTreeMap<String, T>, limit: usize, timestamp: impl Fn(&T) -> &str) {
    if map.len() <= limit {
        return;
    }
    let mut keys: Vec<_> = map.iter().collect();
    keys.sort_by_key(|(_, entry)| timestamp(entry));
    let evicted: Vec<_> = keys
        .into_iter()
        .take(map.len() - limit)
        .map(|(key, _)| key.clone())
        .collect();
    for key in evicted {
        map.remove(&key);
    }
}

#[derive(Clone)]
pub struct PrReviewStateService {
    attribution: JsonStateFile,
    guides: JsonStateFile,
    watches: JsonStateFile,
}

impl PrReviewStateService {
    pub fn new(data_directory: &Path) -> Self {
        Self {
            attribution: JsonStateFile::new(data_directory, "pr-review-attribution.json"),
            guides: JsonStateFile::new(data_directory, "pr-review-guides.json"),
            watches: JsonStateFile::new(data_directory, "pr-watches.json"),
        }
    }

    pub fn get_repo_snapshot(&self, host: &str, path: &str) -> CoreResult<RepoAttributionSnapshot> {
        let mut state: AttributionFile = self.attribution.load()?;
        Ok(summarize_repo(
            host,
            path,
            state.repos.remove(&repo_key(host, path)),
        ))
    }

    pub fn get_file_attribution(
        &self,
        host: &str,
        path: &str,
        relative: &str,
    ) -> CoreResult<FileLineAttribution> {
        let mut state: AttributionFile = self.attribution.load()?;
        let relative = normalize_relative(relative).unwrap_or_else(|| relative.into());
        let fallback = utc_timestamp(OffsetDateTime::now_utc());
        let (ranges, updated_at) = state.repos.get_mut(&repo_key(host, path)).map_or(
            (Vec::new(), fallback.as_str()),
            |repo| {
                (
                    repo.files.remove(&relative).unwrap_or_default(),
                    &repo.updated_at,
                )
            },
        );
        Ok(summarize_file(relative, ranges, updated_at))
    }

    pub fn record_ai_patch(
        &self,
        host: &str,
        path: &str,
        edits: &[AiFileEdit],
        meta: LineAttributionMeta,
    ) -> CoreResult<RepoAttributionSnapshot> {
        let _lock = self.attribution.lock()?;
        let mut state: AttributionFile = self.attribution.load()?;
        let key = repo_key(host, path);
        let updated_at = meta
            .updated_at
            .unwrap_or_else(|| utc_timestamp(OffsetDateTime::now_utc()));
        let replacement = LineAttributionRange {
            start_line: 0,
            end_line: 0,
            origin: LineOrigin::Ai,
            updated_at: updated_at.clone(),
            agent: meta.agent.filter(|agent| !agent.is_empty()),
            session_id: meta.session_id.filter(|session| !session.is_empty()),
        };
        let repo = ensure_repo(&mut state, &key, host, path, &updated_at);
        let mut changed = false;
        for edit in edits {
            let Some(relative) = normalize_relative(&edit.path) else {
                continue;
            };
            if let Some(previous) = edit.previous_path.as_deref().and_then(normalize_relative)
                && previous != relative
                && let Some(ranges) = repo.files.remove(&previous)
            {
                repo.files.insert(relative.clone(), ranges);
                changed = true;
            }
            let hunks = parse_unified_diff_hunks(&edit.patch);
            if hunks.is_empty() {
                continue;
            }
            let existing = repo.files.remove(&relative).unwrap_or_default();
            let ranges = apply_hunks(&existing, &hunks, &replacement);
            if !ranges.is_empty() {
                repo.files.insert(relative, ranges);
            }
            changed = true;
        }
        if changed {
            self.save_attribution(&mut state, &key, &updated_at)?;
        }
        Ok(summarize_repo(host, path, state.repos.remove(&key)))
    }

    pub fn record_human_edit(
        &self,
        host: &str,
        path: &str,
        relative: &str,
        edits: &[HumanEditedRange],
    ) -> CoreResult<FileLineAttribution> {
        let Some(safe_relative) = normalize_relative(relative) else {
            return self.get_file_attribution(host, path, relative);
        };
        if edits.is_empty() {
            return self.get_file_attribution(host, path, relative);
        }
        let _lock = self.attribution.lock()?;
        let mut state: AttributionFile = self.attribution.load()?;
        let key = repo_key(host, path);
        let updated_at = utc_timestamp(OffsetDateTime::now_utc());
        let replacement = LineAttributionRange {
            start_line: 0,
            end_line: 0,
            origin: LineOrigin::Human,
            agent: None,
            session_id: None,
            updated_at: updated_at.clone(),
        };
        let repo = ensure_repo(&mut state, &key, host, path, &updated_at);
        let mut ranges = repo.files.remove(&safe_relative).unwrap_or_default();
        for edit in edits
            .iter()
            .filter(|edit| valid_range(edit.start_line, edit.end_line))
        {
            let new_count = edit.end_line - edit.start_line + 1;
            let delta = edit
                .line_delta
                .filter(|delta| (-MAX_SAFE_INTEGER..=MAX_SAFE_INTEGER).contains(delta))
                .unwrap_or_default();
            let old_count = (new_count - delta).max(0);
            let hunk = DiffHunk {
                old_start: if old_count == 0 {
                    edit.start_line - 1
                } else {
                    edit.start_line
                },
                old_count,
                new_start: edit.start_line,
                new_count,
            };
            ranges = apply_hunks(&ranges, &[hunk], &replacement);
        }
        let result = summarize_file(safe_relative.clone(), ranges, &updated_at);
        if !result.ranges.is_empty() {
            repo.files.insert(safe_relative, result.ranges.clone());
        }
        self.save_attribution(&mut state, &key, &updated_at)?;
        Ok(result)
    }

    pub fn clear_file(
        &self,
        host: &str,
        path: &str,
        relative: &str,
    ) -> CoreResult<FileLineAttribution> {
        let relative = normalize_relative(relative).unwrap_or_else(|| relative.into());
        let _lock = self.attribution.lock()?;
        let mut state: AttributionFile = self.attribution.load()?;
        let updated_at = utc_timestamp(OffsetDateTime::now_utc());
        if let Some(repo) = state.repos.get_mut(&repo_key(host, path))
            && repo.files.remove(&relative).is_some()
        {
            repo.updated_at = updated_at.clone();
            self.attribution.save(&state)?;
        }
        Ok(summarize_file(relative, Vec::new(), &updated_at))
    }

    fn save_attribution(
        &self,
        state: &mut AttributionFile,
        key: &str,
        updated_at: &str,
    ) -> CoreResult<()> {
        let repo = state.repos.get_mut(key).expect("repository was created");
        repo.updated_at = updated_at.into();
        prune_oldest(&mut repo.files, MAX_FILES_PER_REPO, |ranges| {
            ranges
                .iter()
                .map(|range| range.updated_at.as_str())
                .max()
                .unwrap_or_default()
        });
        prune_oldest(&mut state.repos, MAX_REPOS, |repo| &repo.updated_at);
        self.attribution.save(state)
    }
}

fn ensure_repo<'a>(
    state: &'a mut AttributionFile,
    key: &str,
    host: &str,
    path: &str,
    updated_at: &str,
) -> &'a mut StoredRepo {
    state.repos.entry(key.into()).or_insert_with(|| StoredRepo {
        host_id: host.into(),
        repository_path: normalize_repo(path),
        files: BTreeMap::new(),
        updated_at: updated_at.into(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReviewGuideRisk {
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGuideGroup {
    pub id: String,
    pub title: String,
    pub risk: ReviewGuideRisk,
    pub focus_reason: String,
    pub file_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ai_ratio: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGuideChecklistItem {
    pub id: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checked: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewGuideResult {
    pub id: String,
    pub host_id: String,
    pub repository_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    pub diff_hash: String,
    pub overview: String,
    pub risk_summary: String,
    pub walkthrough_order: Vec<ReviewGuideGroup>,
    pub checklist: Vec<ReviewGuideChecklistItem>,
    pub truncated: bool,
    pub agent_label: String,
    pub generated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached: Option<bool>,
}

#[derive(Serialize, Deserialize)]
struct GuideFile {
    version: u8,
    guides: BTreeMap<String, ReviewGuideResult>,
}

impl Default for GuideFile {
    fn default() -> Self {
        Self {
            version: 1,
            guides: BTreeMap::new(),
        }
    }
}

fn guide_key(host: &str, path: &str, base: Option<&str>, head: Option<&str>, hash: &str) -> String {
    json!([
        host,
        normalize_repo(path),
        base.unwrap_or_default(),
        head.unwrap_or_default(),
        hash
    ])
    .to_string()
}

fn mark_cached(mut guide: ReviewGuideResult) -> ReviewGuideResult {
    guide.cached = Some(true);
    guide
}

impl PrReviewStateService {
    pub fn get_cached_guide(
        &self,
        host: &str,
        path: &str,
        base: Option<&str>,
        head: Option<&str>,
        diff_hash: &str,
    ) -> CoreResult<Option<ReviewGuideResult>> {
        let mut state: GuideFile = self.guides.load()?;
        Ok(state
            .guides
            .remove(&guide_key(host, path, base, head, diff_hash))
            .map(mark_cached))
    }

    pub fn get_latest_guide(
        &self,
        host: &str,
        path: &str,
        base: Option<&str>,
    ) -> CoreResult<Option<ReviewGuideResult>> {
        let state: GuideFile = self.guides.load()?;
        let path = normalize_repo(path);
        Ok(state
            .guides
            .into_values()
            .filter(|guide| {
                guide.host_id == host
                    && guide.repository_path == path
                    && base.is_none_or(|base| {
                        guide
                            .base_ref
                            .as_deref()
                            .is_none_or(|stored| stored == base)
                    })
            })
            .max_by(|a, b| a.generated_at.cmp(&b.generated_at))
            .map(mark_cached))
    }

    pub fn save_guide(&self, mut guide: ReviewGuideResult) -> CoreResult<()> {
        let _lock = self.guides.lock()?;
        let mut state: GuideFile = self.guides.load()?;
        guide.repository_path = normalize_repo(&guide.repository_path);
        let key = guide_key(
            &guide.host_id,
            &guide.repository_path,
            guide.base_ref.as_deref(),
            guide.head_sha.as_deref(),
            &guide.diff_hash,
        );
        state.guides.insert(key, guide);
        prune_oldest(&mut state.guides, MAX_GUIDES, |guide| &guide.generated_at);
        self.guides.save(&state)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrWatchForge {
    #[default]
    Github,
    Gitlab,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PrWatchMode {
    #[default]
    Notify,
    Fill,
    AutoSend,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrWatchTrigger {
    CheckFailed,
    ReviewComment,
    ChangesRequested,
    MergeConflict,
}

const DEFAULT_TRIGGERS: &[PrWatchTrigger] = &[
    PrWatchTrigger::CheckFailed,
    PrWatchTrigger::ReviewComment,
    PrWatchTrigger::ChangesRequested,
    PrWatchTrigger::MergeConflict,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PrWatchEventKind {
    Trigger(PrWatchTrigger),
    Lifecycle(PrWatchLifecycle),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PrWatchLifecycle {
    Merged,
    Closed,
    Info,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PrWatchDispatchStatus {
    Notified,
    Filled,
    AutoSent,
    SkippedBudget,
    SkippedCooldown,
    SkippedBusy,
    SkippedDedupe,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrWatchTarget {
    pub host_id: String,
    pub repository_path: String,
    #[serde(default)]
    pub forge: PrWatchForge,
    pub pr_url: String,
    #[serde(
        skip_serializing_if = "Option::is_none",
        default,
        deserialize_with = "optional_safe_integer"
    )]
    pub pr_number: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrWatchEventLogEntry {
    pub id: String,
    pub kind: PrWatchEventKind,
    pub summary: String,
    pub at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dedupe_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatched: Option<PrWatchDispatchStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrWatchRecord {
    pub id: String,
    pub target: PrWatchTarget,
    pub active: bool,
    pub mode: PrWatchMode,
    pub triggers: Vec<PrWatchTrigger>,
    pub poll_interval_ms: u64,
    pub max_auto_runs: u64,
    pub auto_runs_used: u64,
    pub cooldown_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_poll_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_auto_run_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_head_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped_reason: Option<String>,
    pub events: Vec<PrWatchEventLogEntry>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrWatchUpsertInput {
    #[serde(flatten)]
    pub target: PrWatchTarget,
    pub mode: Option<PrWatchMode>,
    pub triggers: Option<Vec<PrWatchTrigger>>,
    pub poll_interval_ms: Option<f64>,
    pub max_auto_runs: Option<f64>,
    pub cooldown_ms: Option<f64>,
    pub active: Option<bool>,
}

pub struct PrWatchEventInput {
    pub kind: PrWatchEventKind,
    pub summary: String,
    pub dedupe_key: Option<String>,
    pub detail: Option<String>,
    pub head_sha: Option<String>,
    /// Whether the caller has an idle auto-send target for this event.
    pub auto_send_available: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredWatch {
    record: PrWatchRecord,
    #[serde(default)]
    seen_dedupe_keys: Vec<String>,
    // Keep the Node poller's forge cursor and merge-conflict state intact.
    #[serde(flatten)]
    forge_state: BTreeMap<String, Value>,
}

#[derive(Serialize, Deserialize)]
struct WatchFile {
    version: u8,
    watches: Vec<StoredWatch>,
}

impl Default for WatchFile {
    fn default() -> Self {
        Self {
            version: 1,
            watches: Vec::new(),
        }
    }
}

fn triggers_or_default(triggers: Vec<PrWatchTrigger>) -> Vec<PrWatchTrigger> {
    let mut unique = Vec::new();
    for trigger in triggers {
        if !unique.contains(&trigger) {
            unique.push(trigger);
        }
    }
    if unique.is_empty() {
        DEFAULT_TRIGGERS.to_vec()
    } else {
        unique
    }
}

fn watch_target_matches(a: &PrWatchTarget, b: &PrWatchTarget) -> bool {
    a.host_id == b.host_id
        && normalize_repo(&a.repository_path) == b.repository_path
        && a.pr_url.trim() == b.pr_url
}

fn limited_text(text: String, limit: usize) -> String {
    text.chars().take(limit).collect()
}

impl PrReviewStateService {
    pub fn list_watches(
        &self,
        host: Option<&str>,
        repo: Option<&str>,
    ) -> CoreResult<Vec<PrWatchRecord>> {
        let state: WatchFile = self.watches.load()?;
        let repo = repo.map(normalize_repo);
        let mut records: Vec<_> = state
            .watches
            .into_iter()
            .map(|stored| stored.record)
            .filter(|record| {
                host.is_none_or(|host| record.target.host_id == host)
                    && repo
                        .as_ref()
                        .is_none_or(|repo| normalize_repo(&record.target.repository_path) == *repo)
            })
            .collect();
        records.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(records)
    }

    pub fn upsert_watch(&self, input: PrWatchUpsertInput) -> CoreResult<PrWatchRecord> {
        let _lock = self.watches.lock()?;
        let mut state: WatchFile = self.watches.load()?;
        let mut target = input.target;
        target.host_id = require_text(&target.host_id, "hostId")?.into();
        target.repository_path =
            normalize_repo(require_text(&target.repository_path, "repositoryPath")?);
        target.pr_url = require_text(&target.pr_url, "prUrl")?.into();
        target.pr_title = target.pr_title.filter(|value| !value.is_empty());
        target.branch = target.branch.filter(|value| !value.is_empty());
        target.session_id = target
            .session_id
            .as_deref()
            .and_then(optional_text)
            .map(str::to_owned);
        target.chat_id = target
            .chat_id
            .as_deref()
            .and_then(optional_text)
            .map(str::to_owned);
        let now = utc_timestamp(OffsetDateTime::now_utc());

        let record = if let Some(stored) = state
            .watches
            .iter_mut()
            .find(|stored| watch_target_matches(&stored.record.target, &target))
        {
            let record = &mut stored.record;
            let prior = &record.target;
            target.pr_number = target.pr_number.or(prior.pr_number);
            target.pr_title = target.pr_title.or_else(|| prior.pr_title.clone());
            target.branch = target.branch.or_else(|| prior.branch.clone());
            target.session_id = target.session_id.or_else(|| prior.session_id.clone());
            target.chat_id = target.chat_id.or_else(|| prior.chat_id.clone());
            record.target = target;
            record
        } else {
            state.watches.push(StoredWatch {
                record: PrWatchRecord {
                    id: state_id(),
                    target,
                    active: true,
                    mode: PrWatchMode::Notify,
                    triggers: DEFAULT_TRIGGERS.to_vec(),
                    poll_interval_ms: DEFAULT_POLL_MS,
                    max_auto_runs: DEFAULT_MAX_AUTO_RUNS,
                    auto_runs_used: 0,
                    cooldown_ms: DEFAULT_COOLDOWN_MS,
                    last_poll_at: None,
                    last_auto_run_at: None,
                    last_head_sha: None,
                    last_error: None,
                    stopped_reason: None,
                    events: Vec::new(),
                    created_at: now.clone(),
                    updated_at: now.clone(),
                },
                seen_dedupe_keys: Vec::new(),
                forge_state: BTreeMap::new(),
            });
            &mut state.watches.last_mut().expect("watch was inserted").record
        };

        record.active = input.active.unwrap_or(record.active);
        record.mode = input.mode.unwrap_or(record.mode);
        if let Some(triggers) = input.triggers {
            record.triggers = triggers_or_default(triggers);
        }
        if let Some(ms) = input.poll_interval_ms {
            record.poll_interval_ms = (ms.round() as u64).max(15_000);
        }
        if let Some(max) = input.max_auto_runs {
            record.max_auto_runs = (max.round() as u64).min(50);
        }
        if let Some(ms) = input.cooldown_ms {
            record.cooldown_ms = ms.round() as u64;
        }
        if record.active {
            record.stopped_reason = None;
            record.last_error = None;
        }
        record.updated_at = now;
        let result = record.clone();
        self.watches.save(&state)?;
        Ok(result)
    }

    pub fn remove_watch(&self, watch_id: &str) -> CoreResult<bool> {
        let _lock = self.watches.lock()?;
        let mut state: WatchFile = self.watches.load()?;
        let count = state.watches.len();
        state.watches.retain(|watch| watch.record.id != watch_id);
        let removed = state.watches.len() < count;
        if removed {
            self.watches.save(&state)?;
        }
        Ok(removed)
    }

    /// Atomically records an event and reserves any auto-send budget for its caller.
    pub fn record_watch_event(
        &self,
        watch_id: &str,
        event: PrWatchEventInput,
    ) -> CoreResult<PrWatchRecord> {
        self.record_watch_event_at(watch_id, event, OffsetDateTime::now_utc())
    }

    fn record_watch_event_at(
        &self,
        watch_id: &str,
        event: PrWatchEventInput,
        now: OffsetDateTime,
    ) -> CoreResult<PrWatchRecord> {
        let _lock = self.watches.lock()?;
        let mut state: WatchFile = self.watches.load()?;
        let stored = state
            .watches
            .iter_mut()
            .find(|watch| watch.record.id == watch_id)
            .ok_or_else(|| CoreError::not_found("PR watch not found"))?;
        let record = &mut stored.record;
        let at = utc_timestamp(now);
        let dispatched = match event.kind {
            PrWatchEventKind::Trigger(trigger)
                if record.active && record.triggers.contains(&trigger) =>
            {
                if event
                    .dedupe_key
                    .as_ref()
                    .is_some_and(|key| stored.seen_dedupe_keys.contains(key))
                {
                    Some(PrWatchDispatchStatus::SkippedDedupe)
                } else {
                    if let Some(key) = &event.dedupe_key {
                        stored.seen_dedupe_keys.push(key.clone());
                        retain_recent(&mut stored.seen_dedupe_keys, MAX_DEDUPE_KEYS);
                    }
                    Some(record_dispatch(record, event.auto_send_available, now, &at))
                }
            }
            PrWatchEventKind::Lifecycle(PrWatchLifecycle::Merged | PrWatchLifecycle::Closed) => {
                record.active = false;
                record.stopped_reason = Some(match event.kind {
                    PrWatchEventKind::Lifecycle(PrWatchLifecycle::Merged) => "merged".into(),
                    _ => "closed".into(),
                });
                Some(PrWatchDispatchStatus::Notified)
            }
            _ => None,
        };

        record.last_poll_at = Some(at.clone());
        if event.head_sha.is_some() {
            record.last_head_sha = event.head_sha;
        }
        record.updated_at = at.clone();
        record.events.push(PrWatchEventLogEntry {
            id: state_id(),
            kind: event.kind,
            summary: limited_text(event.summary, 2_000),
            at,
            dedupe_key: event.dedupe_key,
            dispatched,
            detail: event.detail.map(|detail| limited_text(detail, 2_000)),
        });
        retain_recent(&mut record.events, MAX_WATCH_EVENTS);
        let result = record.clone();
        self.watches.save(&state)?;
        Ok(result)
    }
}

fn retain_recent<T>(entries: &mut Vec<T>, limit: usize) {
    entries.drain(..entries.len().saturating_sub(limit));
}

fn record_dispatch(
    record: &mut PrWatchRecord,
    available: bool,
    now: OffsetDateTime,
    at: &str,
) -> PrWatchDispatchStatus {
    match record.mode {
        PrWatchMode::Notify => PrWatchDispatchStatus::Notified,
        PrWatchMode::Fill => PrWatchDispatchStatus::Filled,
        PrWatchMode::AutoSend if record.auto_runs_used >= record.max_auto_runs => {
            PrWatchDispatchStatus::SkippedBudget
        }
        PrWatchMode::AutoSend if in_cooldown(record, now) => PrWatchDispatchStatus::SkippedCooldown,
        PrWatchMode::AutoSend if !available => PrWatchDispatchStatus::SkippedBusy,
        PrWatchMode::AutoSend => {
            record.auto_runs_used += 1;
            record.last_auto_run_at = Some(at.into());
            PrWatchDispatchStatus::AutoSent
        }
    }
}

fn in_cooldown(record: &PrWatchRecord, now: OffsetDateTime) -> bool {
    record.cooldown_ms > 0
        && record
            .last_auto_run_at
            .as_deref()
            .and_then(|value| {
                OffsetDateTime::parse(value, &time::format_description::well_known::Rfc3339).ok()
            })
            .is_some_and(|last| {
                last.unix_timestamp_nanos() > 0
                    && (now - last).whole_milliseconds() < i128::from(record.cooldown_ms)
            })
}

fn optional_text(value: &str) -> Option<&str> {
    let text = value.trim();
    (!text.is_empty()).then_some(text)
}

fn require_text<'a>(value: &'a str, name: &str) -> CoreResult<&'a str> {
    optional_text(value)
        .filter(|_| value.encode_utf16().count() <= 4096 && !value.contains(['\0', '\n', '\r']))
        .ok_or_else(|| CoreError::invalid_argument(format!("Invalid {name}")))
}

impl PrReviewStateService {
    pub(crate) fn dispatch(&self, method: &str, input: Value) -> CoreResult<Value> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Repo {
            host_id: String,
            repository_path: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct File {
            #[serde(flatten)]
            repo: Repo,
            relative_path: String,
            edited_ranges: Option<Vec<Value>>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Guide {
            #[serde(flatten)]
            repo: Repo,
            base_ref: Option<String>,
            head_sha: Option<String>,
            diff_hash: Option<String>,
        }

        match method {
            "pr-review.attribution-repo" => {
                let repo: Repo = rpc_params(input)?;
                rpc_value(self.get_repo_snapshot(
                    require_text(&repo.host_id, "hostId")?,
                    require_text(&repo.repository_path, "repositoryPath")?,
                )?)
            }
            "pr-review.attribution-file"
            | "pr-review.attribution-record-human"
            | "pr-review.attribution-clear" => {
                let file: File = rpc_params(input)?;
                let host = require_text(&file.repo.host_id, "hostId")?;
                let repo = require_text(&file.repo.repository_path, "repositoryPath")?;
                let path = require_text(&file.relative_path, "relativePath")?;
                let result = match method {
                    "pr-review.attribution-clear" => self.clear_file(host, repo, path)?,
                    "pr-review.attribution-record-human" => {
                        let edits = file
                            .edited_ranges
                            .ok_or_else(|| CoreError::invalid_argument("Invalid editedRanges"))?;
                        let edits: Vec<HumanEditedRange> = edits
                            .into_iter()
                            .take(500)
                            .map(rpc_params)
                            .collect::<CoreResult<_>>()?;
                        if edits
                            .iter()
                            .any(|edit| !valid_range(edit.start_line, edit.end_line))
                        {
                            return Err(CoreError::invalid_argument("Invalid line range"));
                        }
                        self.record_human_edit(host, repo, path, &edits)?
                    }
                    _ => self.get_file_attribution(host, repo, path)?,
                };
                rpc_value(result)
            }
            "pr-review.guide-get" => {
                let guide: Guide = rpc_params(input)?;
                let host = require_text(&guide.repo.host_id, "hostId")?;
                let repo = require_text(&guide.repo.repository_path, "repositoryPath")?;
                let base = guide.base_ref.as_deref().and_then(optional_text);
                let result = match guide.diff_hash {
                    Some(hash) => {
                        self.get_cached_guide(host, repo, base, guide.head_sha.as_deref(), &hash)?
                    }
                    None => self.get_latest_guide(host, repo, base)?,
                };
                rpc_value(result)
            }
            "pr-review.watch-list" => rpc_value(self.list_watches(
                input["hostId"].as_str().and_then(optional_text),
                input["repositoryPath"].as_str().and_then(optional_text),
            )?),
            "pr-review.watch-upsert" => {
                let mut input = input
                    .as_object()
                    .cloned()
                    .ok_or_else(|| CoreError::invalid_argument("Invalid PR watch request"))?;
                if input.get("forge").and_then(Value::as_str) != Some("gitlab") {
                    input.insert("forge".into(), json!("github"));
                }
                if !matches!(
                    input.get("mode").and_then(Value::as_str),
                    Some("notify" | "fill" | "auto-send")
                ) {
                    input.remove("mode");
                }
                if let Some(Value::Array(triggers)) = input.get_mut("triggers") {
                    triggers.retain(|trigger| {
                        matches!(
                            trigger.as_str(),
                            Some(
                                "check_failed"
                                    | "review_comment"
                                    | "changes_requested"
                                    | "merge_conflict"
                            )
                        )
                    });
                } else {
                    input.remove("triggers");
                }
                rpc_value(self.upsert_watch(rpc_params(Value::Object(input))?)?)
            }
            "pr-review.watch-remove" => {
                let watch_id =
                    require_text(input["watchId"].as_str().unwrap_or_default(), "watchId")?;
                Ok(json!({"removed": self.remove_watch(watch_id)?}))
            }
            _ => Err(CoreError::not_found("Unknown PR review RPC method")),
        }
    }
}

#[cfg(test)]
mod tests;
