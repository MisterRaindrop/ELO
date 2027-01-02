use std::{
    collections::{HashMap, HashSet},
    fmt::Write,
};

use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::{
    Error, KnowledgeModule, Result,
    engine::{Engine, lock},
    knowledge::{EntryKind, PendingItem, ProposeResult, hash, normalize},
    now_ms, prefix, re,
    redactor::Redactor,
};

const DEFAULT_RECALL_LIMIT: usize = 5;
const ORIGIN: &str = "pr-review";
const MONTH_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1000.0;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LessonCategory {
    #[default]
    BugPattern,
    CiFix,
    Architecture,
    Security,
    ReviewRule,
}

impl LessonCategory {
    fn as_str(self) -> &'static str {
        match self {
            Self::BugPattern => "bug-pattern",
            Self::CiFix => "ci-fix",
            Self::Architecture => "architecture",
            Self::Security => "security",
            Self::ReviewRule => "review-rule",
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LessonSeverity {
    Low,
    #[default]
    Medium,
    High,
}

impl LessonSeverity {
    fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDistillInput {
    pub repo_path: String,
    pub pr_number: Option<u64>,
    pub pr_url: Option<String>,
    pub branch: Option<String>,
    #[serde(default)]
    pub review_findings: Vec<PrDistillFinding>,
    #[serde(default)]
    pub ci_failures: Vec<PrDistillCiFailure>,
    #[serde(default)]
    pub inline_comments: Vec<PrDistillComment>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDistillFinding {
    pub title: Option<String>,
    #[serde(default)]
    pub category: LessonCategory,
    #[serde(default)]
    pub severity: LessonSeverity,
    #[serde(alias = "filePath", alias = "relativePath", alias = "pathPattern")]
    pub path: Option<String>,
    pub summary: String,
    pub rule_markdown: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDistillCiFailure {
    pub job: Option<String>,
    #[serde(default)]
    pub severity: LessonSeverity,
    #[serde(alias = "filePath", alias = "relativePath", alias = "pathPattern")]
    pub path: Option<String>,
    pub summary: String,
    pub rule_markdown: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrDistillComment {
    pub category: Option<LessonCategory>,
    pub severity: Option<LessonSeverity>,
    #[serde(alias = "filePath", alias = "relativePath", alias = "pathPattern")]
    pub path: Option<String>,
    #[serde(alias = "text")]
    pub body: String,
    pub rule_markdown: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrDraftStatus {
    PendingReview,
}

/// Structured metadata carried by the existing draft and its approved lesson.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrLessonMetadata {
    pub category: LessonCategory,
    pub severity: LessonSeverity,
    pub summary: String,
    pub file_globs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DistilledLessonDraft {
    pub id: String,
    pub fingerprint: String,
    pub title: String,
    pub category: LessonCategory,
    pub severity: LessonSeverity,
    pub summary: String,
    pub rule_markdown: String,
    pub repo_scope: String,
    pub file_globs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_pr_url: Option<String>,
    pub created_at: i64,
    pub status: PrDraftStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RecallQuery {
    pub repo_path: String,
    pub changed_files: Vec<String>,
    pub query_text: Option<String>,
    pub max_results: usize,
}

impl Default for RecallQuery {
    fn default() -> Self {
        Self {
            repo_path: String::new(),
            changed_files: Vec::new(),
            query_text: None,
            max_results: DEFAULT_RECALL_LIMIT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecalledLesson {
    pub id: String,
    pub title: String,
    pub category: LessonCategory,
    pub severity: LessonSeverity,
    pub summary: String,
    pub rule_markdown: String,
    pub score: f64,
    pub matched_files: Vec<String>,
}

/// Queue new lessons for human review and return the drafts created by this call.
/// The engine lock serializes the fingerprint check with queue writes and approval.
pub async fn distill_pr_review_to_drafts(
    knowledge: &KnowledgeModule,
    input: &PrDistillInput,
) -> Result<Vec<DistilledLessonDraft>> {
    distill_pr_review_with_count(knowledge, input)
        .await
        .map(|(drafts, _)| drafts)
}

pub(crate) async fn distill_pr_review_with_count(
    knowledge: &KnowledgeModule,
    input: &PrDistillInput,
) -> Result<(Vec<DistilledLessonDraft>, usize)> {
    let input = input.clone();
    let (drafts, result) = knowledge
        .with_engine(move |engine| {
            let mut drafts = Vec::new();
            let result = enqueue_pr_lessons(engine, &input, &mut drafts);
            Ok((drafts, result))
        })
        .await?;
    if !drafts.is_empty() {
        knowledge.review_changed().await;
        let count = drafts.len();
        knowledge
            .notify(
                "Knowledge Base: New lessons to review",
                &format!("{count} lessons to review"),
            )
            .await;
    }
    Ok((drafts, result?))
}

fn enqueue_pr_lessons(
    engine: &mut Engine,
    input: &PrDistillInput,
    drafts: &mut Vec<DistilledLessonDraft>,
) -> Result<usize> {
    let redactor = &engine.redactor;
    let repo_path = repository_path(&input.repo_path)?;
    let repo_scope = redact(redactor, &repo_path, 500);
    let source_pr_url = input
        .pr_url
        .as_deref()
        .and_then(|url| optional_text(redactor, url, 400));
    let mut sources: Vec<_> = source_pr_url.iter().cloned().collect();
    let branch = input
        .branch
        .as_deref()
        .and_then(|branch| optional_text(redactor, branch, 200));
    match (input.pr_number, branch) {
        (Some(number), Some(branch)) => sources.push(format!("PR #{number} ({branch})")),
        (Some(number), None) => sources.push(format!("PR #{number}")),
        (None, Some(branch)) => sources.push(format!("Branch {branch}")),
        (None, None) => {}
    }

    let mut known: HashSet<String> = engine
        .repo
        .list()?
        .iter()
        .filter(|entry| entry.project.as_deref() == Some(&repo_scope))
        .filter_map(|entry| entry.signature.clone())
        .collect();
    known.extend(
        engine
            .queue
            .list()?
            .into_iter()
            .filter(|item| item.project.as_deref() == Some(&repo_scope))
            .filter_map(|item| item.signature),
    );

    let findings = input.review_findings.iter().map(|finding| {
        (
            finding.category,
            finding.severity,
            finding.path.as_deref(),
            finding.summary.as_str(),
            finding.title.as_deref(),
            finding.rule_markdown.as_deref(),
        )
    });
    let ci_titles: Vec<_> = input
        .ci_failures
        .iter()
        .map(|failure| {
            failure
                .job
                .as_deref()
                .map(|job| format!("CI failure in {job}"))
        })
        .collect();
    let ci_failures = input
        .ci_failures
        .iter()
        .zip(&ci_titles)
        .map(|(failure, title)| {
            (
                LessonCategory::CiFix,
                failure.severity,
                failure.path.as_deref(),
                failure.summary.as_str(),
                title.as_deref(),
                failure.rule_markdown.as_deref(),
            )
        });
    let inline_comments = input.inline_comments.iter().map(|comment| {
        (
            comment.category.unwrap_or(LessonCategory::ReviewRule),
            comment.severity.unwrap_or(LessonSeverity::Low),
            comment.path.as_deref(),
            comment.body.as_str(),
            None,
            comment.rule_markdown.as_deref(),
        )
    });

    let mut clusters = Vec::<PendingItem>::new();
    let mut by_fingerprint = HashMap::<String, usize>::new();
    let mut skipped_duplicates = 0;
    for (category, severity, path, summary, title, rule) in
        findings.chain(ci_failures).chain(inline_comments)
    {
        let summary = redact(redactor, summary, 2_000);
        let normalized_summary = normalized_summary(&summary);
        if normalized_summary.is_empty() {
            continue;
        }
        let path_pattern = match path.filter(|path| !path.trim().is_empty()) {
            Some(path) => {
                let Some(relative) = relative_path(path, &repo_path) else {
                    continue;
                };
                if relative.encode_utf16().count() > 1_000 {
                    continue;
                }
                redact(redactor, &relative, 1_000)
            }
            None => String::new(),
        };
        let fingerprint = hash(&format!(
            "{}\0{path_pattern}\0{normalized_summary}",
            category.as_str()
        ));
        if known.contains(&fingerprint) {
            skipped_duplicates += 1;
            continue;
        }
        let rule = rule.and_then(|rule| optional_text(redactor, rule, 12_000));
        if let Some(&index) = by_fingerprint.get(&fingerprint) {
            skipped_duplicates += 1;
            let existing = &mut clusters[index];
            if let Some(metadata) = &mut existing.pr_lesson {
                metadata.severity = metadata.severity.max(severity);
            }
            if existing
                .body
                .starts_with("Review for this failure mode:\n\n")
                && let Some(rule) = rule
            {
                existing.body = rule;
            }
            continue;
        }
        let title = title
            .and_then(|title| optional_text(redactor, title, 200))
            .unwrap_or_else(|| prefix(summary.lines().next().unwrap_or(&summary), 120).into());
        let body = rule.unwrap_or_else(|| format!("Review for this failure mode:\n\n{summary}"));
        by_fingerprint.insert(fingerprint.clone(), clusters.len());
        clusters.push(PendingItem {
            title,
            body,
            tags: vec![ORIGIN.into(), category.as_str().into()],
            project: Some(repo_scope.clone()),
            sources: sources.clone(),
            signature: Some(fingerprint),
            origin: ORIGIN.into(),
            status: Some(PrDraftStatus::PendingReview),
            pr_lesson: Some(PrLessonMetadata {
                category,
                severity,
                summary,
                file_globs: [path_pattern]
                    .into_iter()
                    .filter(|path| !path.is_empty())
                    .collect(),
            }),
            ..PendingItem::default()
        });
    }

    for item in clusters {
        let item = match engine.queue.add(item, redactor)? {
            ProposeResult::Added { item } => item,
            ProposeResult::Duplicate { .. } => {
                skipped_duplicates += 1;
                continue;
            }
            ProposeResult::Dismissed { .. } | ProposeResult::Exists { .. } => continue,
        };
        let Some(metadata) = item.pr_lesson else {
            continue;
        };
        drafts.push(DistilledLessonDraft {
            id: item.id,
            fingerprint: item.signature.unwrap_or_default(),
            title: item.title,
            category: metadata.category,
            severity: metadata.severity,
            summary: metadata.summary,
            rule_markdown: item.body,
            repo_scope: repo_scope.clone(),
            file_globs: metadata.file_globs,
            source_pr_url: source_pr_url.clone(),
            created_at: item.created_at,
            status: PrDraftStatus::PendingReview,
        });
    }
    Ok(skipped_duplicates)
}

/// Rank approved lessons from this repository against the files and text in a review.
pub fn recall_lessons_for_context(
    knowledge: &KnowledgeModule,
    query: &RecallQuery,
) -> Result<Vec<RecalledLesson>> {
    if query.max_results == 0 {
        return Ok(Vec::new());
    }
    let mut engine = lock(&knowledge.inner.engine)?;
    let Engine { repo, redactor, .. } = &mut *engine;
    let repo_path = repository_path(&query.repo_path)?;
    let repo_scope = redact(redactor, &repo_path, 500);
    let changed_files: Vec<_> = query
        .changed_files
        .iter()
        .filter_map(|path| relative_path(path, &repo_path))
        .map(|path| redact(redactor, &path, 1_000))
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let keywords = tokens(&redactor.redact(query.query_text.as_deref().unwrap_or_default()));
    let now = now_ms();
    let mut lessons = Vec::new();
    for entry in repo.list()? {
        if entry.kind != EntryKind::Experience
            || !matches!(entry.status.as_str(), "active" | "approved")
            || entry.project.as_deref() != Some(&repo_scope)
        {
            continue;
        }
        let rule_markdown = redact(redactor, &entry.body, 12_000);
        let (category, severity, summary, patterns) = match &entry.pr_lesson {
            Some(metadata) => (
                metadata.category,
                metadata.severity,
                redact(redactor, &metadata.summary, 2_000),
                metadata.file_globs.as_slice(),
            ),
            None => (
                LessonCategory::ReviewRule,
                LessonSeverity::Medium,
                prefix(&rule_markdown, 360).to_owned(),
                &[][..],
            ),
        };
        let title = redact(redactor, &entry.title, 200);
        let lesson_tokens = tokens(&format!(
            "{title}\n{summary}\n{rule_markdown}\n{}",
            entry.keywords.join(" ")
        ));
        let keyword_matches = keywords.intersection(&lesson_tokens).count();
        let matchers: Vec<_> = patterns
            .iter()
            .map(|pattern| (pattern, glob_regex(pattern)))
            .collect();
        let mut file_score: f64 = 0.0;
        let mut matched_files = Vec::new();
        for file in &changed_files {
            let strength = matchers
                .iter()
                .map(|(pattern, regex)| file_match(pattern, regex.as_ref(), file))
                .fold(0.0, f64::max);
            if strength > 0.0 {
                file_score = file_score.max(strength);
                matched_files.push(file.clone());
            }
        }
        if file_score == 0.0
            && keyword_matches == 0
            && (!patterns.is_empty() || !keywords.is_empty())
        {
            continue;
        }
        let text_score = 4.0 * keyword_matches as f64 / keywords.len().max(1) as f64;
        let severity_score = match severity {
            LessonSeverity::High => 1.0,
            LessonSeverity::Medium => 0.5,
            LessonSeverity::Low => 0.0,
        };
        let age = now.saturating_sub(entry.updated).max(0) as f64;
        let recency_score = 1.0 / (1.0 + age / MONTH_MS);
        lessons.push(RecalledLesson {
            id: entry.id.clone(),
            title,
            category,
            severity,
            summary,
            rule_markdown,
            score: 1.0 + file_score + text_score + severity_score + recency_score,
            matched_files,
        });
    }
    lessons.sort_by(|a, b| b.score.total_cmp(&a.score).then_with(|| a.id.cmp(&b.id)));
    lessons.truncate(query.max_results);
    Ok(lessons)
}

/// Format the approved rules as a single Markdown fence that their contents cannot close.
pub fn format_recalled_lessons_prompt(lessons: &[RecalledLesson]) -> String {
    if lessons.is_empty() {
        return String::new();
    }
    let mut markdown = String::new();
    for lesson in lessons {
        let _ = writeln!(
            markdown,
            "### {} ({} · {})\n\n{}\n",
            lesson.title.replace(['\r', '\n'], " "),
            lesson.category.as_str(),
            lesson.severity.as_str(),
            lesson.summary.trim()
        );
        if !lesson.matched_files.is_empty() {
            let _ = writeln!(
                markdown,
                "Matched files: {}\n",
                lesson.matched_files.join(", ")
            );
        }
        let _ = writeln!(markdown, "{}\n", lesson.rule_markdown.trim());
    }
    let fence = "`".repeat(
        re!(r"`+")
            .find_iter(&markdown)
            .map(|run| run.len() + 1)
            .max()
            .unwrap_or(3)
            .max(3),
    );
    format!(
        "## Relevant approved knowledge\n\n{fence}markdown\n{}\n{fence}",
        markdown.trim_end()
    )
}

fn redact(redactor: &Redactor, value: &str, limit: usize) -> String {
    prefix(redactor.redact(value).trim(), limit).to_owned()
}

fn optional_text(redactor: &Redactor, value: &str, limit: usize) -> Option<String> {
    let text = redact(redactor, value, limit);
    (!text.is_empty()).then_some(text)
}

fn normalized_summary(summary: &str) -> String {
    let summary = re!(r"\[已(?:脱敏:[a-z0-9-]+:[0-9a-f]{8}|省略:\d+字符)\]")
        .replace_all(summary, " redacted ");
    normalize(&summary)
        .split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn tokens(text: &str) -> HashSet<String> {
    normalized_summary(text)
        .split_whitespace()
        .filter(|token| {
            token.chars().count() > 1
                && !matches!(
                    *token,
                    "an" | "and"
                        | "are"
                        | "as"
                        | "at"
                        | "be"
                        | "by"
                        | "for"
                        | "from"
                        | "in"
                        | "is"
                        | "it"
                        | "of"
                        | "on"
                        | "or"
                        | "redacted"
                        | "that"
                        | "the"
                        | "this"
                        | "to"
                        | "with"
                )
        })
        .map(str::to_owned)
        .collect()
}

fn repository_path(raw: &str) -> Result<String> {
    let path = normalize_path(raw);
    if path.is_empty() || path.encode_utf16().count() > 500 || path.contains(['\r', '\n', '\0']) {
        return Err(Error::Invalid("A valid repository path is required".into()));
    }
    Ok(if has_drive(&path) {
        path.to_lowercase()
    } else {
        path
    })
}

fn has_drive(path: &str) -> bool {
    path.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && path.as_bytes().get(1..3) == Some(b":/")
}

fn normalize_path(raw: &str) -> String {
    let path = raw.trim().replace('\\', "/");
    let (root, rest) = if has_drive(&path) {
        path.split_at(3)
    } else if let Some(rest) = path.strip_prefix("//") {
        ("//", rest)
    } else if let Some(rest) = path.strip_prefix('/') {
        ("/", rest)
    } else {
        ("", path.as_str())
    };
    let mut parts = Vec::new();
    for part in rest.split('/') {
        match part {
            "" | "." => {}
            ".." if parts.last().is_some_and(|last| *last != "..") => {
                parts.pop();
            }
            ".." if !root.is_empty() => {}
            _ => parts.push(part),
        }
    }
    format!("{root}{}", parts.join("/"))
}

fn relative_path(raw: &str, repo: &str) -> Option<String> {
    if raw.contains(['\r', '\n', '\0']) {
        return None;
    }
    let path = normalize_path(raw);
    let path = if has_drive(repo) {
        path.to_lowercase()
    } else {
        path
    };
    let path = if path.starts_with('/') || has_drive(&path) {
        let relative = path.strip_prefix(repo)?;
        if repo.ends_with('/') {
            relative
        } else {
            relative.strip_prefix('/')?
        }
    } else {
        &path
    };
    if path.is_empty() || path == ".." || path.starts_with("../") {
        return None;
    }
    Some(if raw.trim_end().ends_with(['/', '\\']) {
        format!("{path}/")
    } else {
        path.into()
    })
}

fn glob_regex(pattern: &str) -> Option<Regex> {
    if !pattern.contains(['*', '?']) {
        return None;
    }
    let mut regex = String::from(r"\A");
    let mut characters = pattern.chars().peekable();
    while let Some(character) = characters.next() {
        match character {
            '*' if characters.next_if_eq(&'*').is_some() => {
                regex.push_str(if characters.next_if_eq(&'/').is_some() {
                    "(?:.*/)?"
                } else {
                    ".*"
                });
            }
            '*' => regex.push_str("[^/]*"),
            '?' => regex.push_str("[^/]"),
            literal => regex.push_str(&regex::escape(&literal.to_string())),
        }
    }
    regex.push_str(r"\z");
    Regex::new(&regex).ok()
}

fn file_match(pattern: &str, regex: Option<&Regex>, file: &str) -> f64 {
    if pattern == file || regex.is_some_and(|regex| regex.is_match(file)) {
        return 6.0;
    }
    if pattern.ends_with('/') && file.starts_with(pattern)
        || file.ends_with('/') && pattern.starts_with(file)
    {
        return 3.0;
    }
    if regex.is_none()
        && !pattern.ends_with('/')
        && let Some((directory, _)) = pattern.rsplit_once('/')
        && file
            .strip_prefix(directory)
            .is_some_and(|rest| rest.starts_with('/'))
    {
        return 2.0;
    }
    0.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{KnowledgeOptions, knowledge::Entry};
    use serde_json::{Value, json};
    use tempfile::TempDir;

    fn knowledge() -> (TempDir, KnowledgeModule) {
        let dir = tempfile::tempdir().unwrap();
        let knowledge = KnowledgeModule::open(
            KnowledgeOptions::new(dir.path(), "test-redaction-key"),
            None,
            None,
        )
        .unwrap();
        (dir, knowledge)
    }

    fn approve(knowledge: &KnowledgeModule, draft: &DistilledLessonDraft) -> Entry {
        let mut engine = lock(&knowledge.inner.engine).unwrap();
        let Engine {
            queue,
            repo,
            redactor,
            ..
        } = &mut *engine;
        queue
            .approve(repo, &draft.id, None, None, redactor)
            .unwrap()
            .0
    }

    #[tokio::test]
    async fn rpc_distills_and_recalls_approved_lessons_from_the_same_store() {
        use elo_protocol::{rpc::RpcRequest, traits::CoreModule};

        let (_dir, knowledge) = knowledge();
        let call = |method: &str, params| {
            knowledge.handle_rpc(RpcRequest {
                id: method.into(),
                method: method.into(),
                params,
                timeout_ms: None,
            })
        };
        let finding = json!({"summary": "Persist before retrying", "path": "src/retry.rs"});
        let input = json!({
            "repoPath": "/checkout/repo",
            "reviewFindings": [finding.clone(), finding, {"summary": ""}],
        });
        let first = call("knowledge.pr-distill", input.clone()).await;
        assert!(first.ok, "{first:?}");
        let first = first.result.unwrap();
        assert_eq!(first["skippedDuplicates"], 1);
        let drafts: Vec<DistilledLessonDraft> =
            serde_json::from_value(first["drafts"].clone()).unwrap();
        assert_eq!(drafts.len(), 1);
        let retry = call("knowledge.pr-distill", input).await.result.unwrap();
        assert_eq!(retry, json!({"drafts": [], "skippedDuplicates": 2}));

        let query = json!({"repoPath": "/checkout/repo", "changedFiles": ["src/retry.rs"]});
        let pending = call("knowledge.recall", query.clone())
            .await
            .result
            .unwrap();
        assert_eq!(pending, json!({"lessons": [], "promptMarkdown": ""}));
        approve(&knowledge, &drafts[0]);
        let recalled = call("knowledge.recall", query).await;
        assert!(recalled.ok, "{recalled:?}");
        let recalled = recalled.result.unwrap();
        assert_eq!(
            recalled["lessons"][0]["matchedFiles"],
            json!(["src/retry.rs"])
        );
        assert!(
            recalled["promptMarkdown"]
                .as_str()
                .unwrap()
                .contains("Persist before retrying")
        );
    }

    #[tokio::test]
    async fn redacts_findings_ci_comments_and_provenance_before_persisting() {
        let (dir, knowledge) = knowledge();
        let input: PrDistillInput = serde_json::from_value(json!({
            "repoPath": "/checkout/repo/",
            "prNumber": 42,
            "prUrl": "https://example.test/pr/42",
            "branch": "audit/reviewer@example.test",
            "reviewFindings": [{
                "category": "security",
                "severity": "high",
                "filePath": "src/reviewer@example.test/config.rs",
                "title": "Credentials for reviewer@example.test",
                "summary": "Leaked Bearer abcdef1234567890",
                "ruleMarkdown": "Never record password=supersecret12"
            }],
            "ciFailures": [{"job": "test suite", "summary": "Failure reported to reviewer@example.test"}],
            "inlineComments": [{"body": "Remove reviewer@example.test from the fixtures"}]
        })).unwrap();

        let drafts = distill_pr_review_to_drafts(&knowledge, &input)
            .await
            .unwrap();
        assert_eq!(drafts.len(), 3);
        assert_eq!(
            drafts
                .iter()
                .map(|draft| draft.category)
                .collect::<Vec<_>>(),
            [
                LessonCategory::Security,
                LessonCategory::CiFix,
                LessonCategory::ReviewRule
            ]
        );
        assert_eq!(drafts[0].repo_scope, "/checkout/repo");
        assert_eq!(drafts[0].source_pr_url.as_deref(), input.pr_url.as_deref());
        assert_eq!(drafts[0].severity, LessonSeverity::High);
        assert!(drafts[0].file_globs[0].contains("[已脱敏:email:"));
        assert!(drafts[0].created_at > 0);
        for draft in &drafts {
            let stored = std::fs::read_to_string(
                dir.path().join(format!("pending/items/{}.json", draft.id)),
            )
            .unwrap();
            let exported = serde_json::to_string(draft).unwrap();
            for text in [&stored, &exported] {
                for private in ["reviewer@example.test", "abcdef1234567890", "supersecret12"] {
                    assert!(!text.contains(private));
                }
                assert!(text.contains("pending_review"));
                assert!(text.contains(&draft.fingerprint));
            }
            let item: Value = serde_json::from_str(&stored).unwrap();
            assert_eq!(item["origin"], "pr-review");
            assert_eq!(item["sources"][0], "https://example.test/pr/42");
        }
    }

    #[tokio::test]
    async fn deduplicates_batches_and_retries_across_review_states() {
        let (dir, knowledge) = knowledge();
        let input: PrDistillInput = serde_json::from_value(json!({
            "repoPath": "/checkout/repo",
            "reviewFindings": [
                {"title":"Retry ordering", "summary":"Retry can drop a write.", "path":"src/./retry.rs"},
                {"title":"Retry ordering", "summary":"Retry can drop a write.", "path":"src/worker.rs"}
            ],
            "inlineComments": [{
                "category":"bug-pattern", "severity":"high", "path":"/checkout/repo/src/retry.rs",
                "body":"RETRY can drop a write!", "ruleMarkdown":"Persist before retrying."
            }]
        })).unwrap();

        let (first, second) = tokio::join!(
            distill_pr_review_to_drafts(&knowledge, &input),
            distill_pr_review_to_drafts(&knowledge, &input),
        );
        let drafts = first
            .unwrap()
            .into_iter()
            .chain(second.unwrap())
            .collect::<Vec<_>>();
        assert_eq!(drafts.len(), 2);
        assert_ne!(drafts[0].fingerprint, drafts[1].fingerprint);
        assert_eq!(drafts[0].severity, LessonSeverity::High);
        assert_eq!(drafts[0].rule_markdown, "Persist before retrying.");
        assert!(
            distill_pr_review_to_drafts(&knowledge, &input)
                .await
                .unwrap()
                .is_empty()
        );

        let approved = approve(&knowledge, &drafts[0]);
        assert_eq!(
            approved.signature.as_deref(),
            Some(drafts[0].fingerprint.as_str())
        );
        lock(&knowledge.inner.engine)
            .unwrap()
            .queue
            .reject(&drafts[1].id, None)
            .unwrap();

        let reopened = KnowledgeModule::open(
            KnowledgeOptions::new(dir.path(), "test-redaction-key"),
            None,
            None,
        )
        .unwrap();
        assert!(
            distill_pr_review_to_drafts(&reopened, &input)
                .await
                .unwrap()
                .is_empty()
        );
        let other_repo = PrDistillInput {
            repo_path: "/another/repo".into(),
            ..input
        };
        assert_eq!(
            distill_pr_review_to_drafts(&reopened, &other_repo)
                .await
                .unwrap()
                .len(),
            2
        );
    }

    #[tokio::test]
    async fn recalls_only_approved_scoped_lessons_by_glob_directory_and_keywords() {
        let (_dir, knowledge) = knowledge();
        let mut input: PrDistillInput = serde_json::from_value(json!({
            "repoPath":"C:\\work\\Repo",
            "reviewFindings":[
                {"title":"Scoped glob", "summary":"Retry ordering", "path":"src/**/retry?.rs", "severity":"high"},
                {"title":"Directory neighbor", "summary":"Persistence bounds", "path":"src/retry2.txt"},
                {"title":"Keyword only", "summary":"Retry selection ordering", "path":"tests/task.rs"},
                {"title":"Unrelated", "summary":"Sidebar rendering", "path":"ui/button.ts"},
                {"title":"Pending exact match", "summary":"Retry selection ordering", "path":"src/retry1.rs"}
            ]
        })).unwrap();
        let drafts = distill_pr_review_to_drafts(&knowledge, &input)
            .await
            .unwrap();
        for draft in &drafts[..4] {
            approve(&knowledge, draft);
        }
        input.repo_path = "C:/work/other".into();
        let other = distill_pr_review_to_drafts(&knowledge, &input)
            .await
            .unwrap();
        approve(&knowledge, &other[0]);

        let mut query: RecallQuery = serde_json::from_value(json!({
            "repoPath": "c:/WORK/Repo/",
            "changedFiles": ["src/retry1.rs", "src/nested/retry2.rs", "c:/work/repo/src/retry1.rs"],
            "queryText": "Retry selection ordering"
        }))
        .unwrap();
        assert_eq!(query.max_results, 5);
        let recalled = recall_lessons_for_context(&knowledge, &query).unwrap();
        assert_eq!(
            recalled
                .iter()
                .map(|lesson| lesson.title.as_str())
                .collect::<Vec<_>>(),
            ["Scoped glob", "Keyword only", "Directory neighbor"]
        );
        assert_eq!(
            recalled[0].matched_files,
            ["src/nested/retry2.rs", "src/retry1.rs"]
        );
        assert!(recalled[1].matched_files.is_empty());
        assert_eq!(recalled[2].matched_files, recalled[0].matched_files);
        assert!(
            recalled
                .windows(2)
                .all(|pair| pair[0].score > pair[1].score)
        );
        query.max_results = 1;
        assert_eq!(
            recall_lessons_for_context(&knowledge, &query)
                .unwrap()
                .len(),
            1
        );
        query.max_results = 0;
        assert!(
            recall_lessons_for_context(&knowledge, &query)
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn severity_and_recency_break_relevance_ties_and_existing_lessons_are_supported() {
        let (_dir, knowledge) = knowledge();
        let now = now_ms();
        {
            let mut engine = lock(&knowledge.inner.engine).unwrap();
            for (id, severity, updated, status) in [
                ("recent-high", Some(LessonSeverity::High), now, "active"),
                (
                    "old-high",
                    Some(LessonSeverity::High),
                    now - 180 * 86_400_000,
                    "active",
                ),
                ("legacy", None, now - 180 * 86_400_000, "active"),
                ("archived", Some(LessonSeverity::High), now, "archived"),
            ] {
                engine
                    .repo
                    .write(
                        Entry {
                            id: format!("experience/repo/{id}"),
                            title: id.into(),
                            body: "Preserve retry ordering.".into(),
                            project: Some("/repo".into()),
                            status: status.into(),
                            created: updated,
                            updated,
                            pr_lesson: severity.map(|severity| PrLessonMetadata {
                                category: LessonCategory::BugPattern,
                                severity,
                                summary: "Retry ordering".into(),
                                file_globs: Vec::new(),
                            }),
                            ..Entry::default()
                        },
                        true,
                        None,
                        None,
                    )
                    .unwrap();
            }
        }
        let recalled = recall_lessons_for_context(
            &knowledge,
            &RecallQuery {
                repo_path: "/repo".into(),
                query_text: Some("retry ordering".into()),
                ..RecallQuery::default()
            },
        )
        .unwrap();
        assert_eq!(
            recalled
                .iter()
                .map(|lesson| lesson.title.as_str())
                .collect::<Vec<_>>(),
            ["recent-high", "old-high", "legacy"]
        );
        assert_eq!(recalled[2].category, LessonCategory::ReviewRule);
    }

    #[test]
    fn prompt_uses_one_outer_fence_longer_than_inner_markdown_fences() {
        let prompt = format_recalled_lessons_prompt(&[RecalledLesson {
            id: "lesson".into(),
            title: "Retry safely".into(),
            category: LessonCategory::BugPattern,
            severity: LessonSeverity::High,
            summary: "Protect the transaction.".into(),
            rule_markdown: "````md\n```\nNested content\n```\n````".into(),
            score: 1.0,
            matched_files: vec!["src/retry.rs".into()],
        }]);
        assert!(prompt.starts_with("## Relevant approved knowledge\n\n`````markdown\n"));
        assert!(prompt.contains("### Retry safely (bug-pattern · high)"));
        assert!(prompt.contains("Matched files: src/retry.rs"));
        assert!(prompt.contains("Nested content"));
        assert!(prompt.ends_with("\n`````"));
        assert!(format_recalled_lessons_prompt(&[]).is_empty());
    }
}
