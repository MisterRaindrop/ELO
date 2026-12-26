use crate::{action_broker::AuditStore, hash, now_ms, valid_id};
use async_trait::async_trait;
use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::BTreeMap,
    sync::{Arc, RwLock},
    time::Duration,
};

const MAX_SOURCES: usize = 8;
const MAX_TEXT_BYTES: usize = 24_000;

#[derive(Debug, Clone)]
pub struct ContextPrincipal {
    pub session_id: String,
    pub provider_id: String,
    pub discussion_id: String,
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Discussion,
    Project,
    Workspace,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ScopeRequest {
    #[default]
    Discussion,
    Project {
        project_id: Option<String>,
    },
    Workspace,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContextScope {
    Discussion(String),
    Project(String),
    Workspace,
}

impl ContextScope {
    fn kind(&self) -> ScopeKind {
        match self {
            Self::Discussion(_) => ScopeKind::Discussion,
            Self::Project(_) => ScopeKind::Project,
            Self::Workspace => ScopeKind::Workspace,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextRef {
    pub source: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(
    tag = "tool",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum ContextTool {
    CurrentWorkspaceContext,
    TasksOverview {
        task_ids: Option<Vec<String>>,
    },
    SearchMoshiContext {
        query: String,
        sources: Option<Vec<String>>,
    },
    ReadMoshiRef {
        #[serde(rename = "ref")]
        reference: ContextRef,
    },
}

impl ContextTool {
    fn name(&self) -> &'static str {
        match self {
            Self::CurrentWorkspaceContext => "current_workspace_context",
            Self::TasksOverview { .. } => "tasks_overview",
            Self::SearchMoshiContext { .. } => "search_moshi_context",
            Self::ReadMoshiRef { .. } => "read_moshi_ref",
        }
    }

    fn limit(&self) -> usize {
        match self {
            Self::CurrentWorkspaceContext => 8,
            Self::TasksOverview { .. } | Self::SearchMoshiContext { .. } => 20,
            Self::ReadMoshiRef { .. } => 1,
        }
    }

    fn accepts_source(&self, source: &str) -> bool {
        match self {
            Self::ReadMoshiRef { reference } => reference.source == source,
            Self::SearchMoshiContext {
                sources: Some(sources),
                ..
            } => sources.iter().any(|s| s == source),
            _ => true,
        }
    }

    fn accepts_id(&self, id: &str) -> bool {
        match self {
            Self::ReadMoshiRef { reference } => reference.id == id,
            Self::TasksOverview {
                task_ids: Some(ids),
            } => ids.iter().any(|candidate| candidate == id),
            _ => true,
        }
    }

    fn validate(&self) -> bool {
        match self {
            Self::CurrentWorkspaceContext => true,
            Self::TasksOverview { task_ids } => task_ids.as_ref().is_none_or(|ids| {
                !ids.is_empty() && ids.len() <= self.limit() && ids.iter().all(|s| valid_id(s))
            }),
            Self::SearchMoshiContext { query, sources } => {
                !query.trim().is_empty()
                    && query.chars().count() <= 500
                    && sources.as_ref().is_none_or(|names| {
                        !names.is_empty()
                            && names.len() <= MAX_SOURCES
                            && names.iter().all(|source| valid_source(source))
                    })
            }
            Self::ReadMoshiRef { reference } => {
                valid_source(&reference.source)
                    && valid_id(&reference.id)
                    && reference.cursor.as_deref().is_none_or(valid_id)
            }
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextRequest {
    #[serde(flatten)]
    pub tool: ContextTool,
    #[serde(default)]
    pub scope: ScopeRequest,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct ContextCandidate {
    pub id: String,
    pub discussion_id: Option<String>,
    pub project_id: Option<String>,
}

pub struct ContextPage {
    pub text: String,
    pub next_cursor: Option<String>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextItem {
    pub source: String,
    pub captured_at: String,
    pub text: String,
    pub truncated: bool,
    #[serde(rename = "ref")]
    pub reference: ContextRef,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_ref: Option<ContextRef>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextResult {
    pub source: Vec<String>,
    pub captured_at: String,
    pub items: Vec<ContextItem>,
    pub truncated: bool,
    pub unavailable_reason: Option<&'static str>,
}

#[async_trait]
pub trait ContextReader: Send + Sync {
    fn source(&self) -> &str;
    fn scopes(&self) -> &[ScopeKind];
    fn supports(&self, tool: &ContextTool) -> bool;

    /// Enumerates authoritative membership before the broker opens candidate content.
    async fn candidates(
        &self,
        tool: &ContextTool,
        scope: &ContextScope,
        limit: usize,
    ) -> CoreResult<Vec<ContextCandidate>>;
    async fn read(
        &self,
        candidate: &ContextCandidate,
        scope: &ContextScope,
        cursor: Option<&str>,
    ) -> CoreResult<ContextPage>;
}

pub trait ContextConsent: Send + Sync {
    fn allows(&self, principal: &ContextPrincipal, source: &str, scope: &ContextScope) -> bool;
}

pub struct ContextBroker {
    audit: Arc<AuditStore>,
    readers: RwLock<BTreeMap<String, Arc<dyn ContextReader>>>,
    consent: Option<Arc<dyn ContextConsent>>,
}

impl ContextBroker {
    pub fn new(audit: Arc<AuditStore>, consent: Option<Arc<dyn ContextConsent>>) -> Self {
        Self {
            audit,
            readers: RwLock::new(BTreeMap::new()),
            consent,
        }
    }

    pub fn register(&self, reader: Arc<dyn ContextReader>) -> CoreResult<()> {
        let source = reader.source().to_owned();
        if !valid_source(&source)
            || reader.scopes().is_empty()
            || (source == "daily-chat"
                && reader
                    .scopes()
                    .iter()
                    .any(|scope| *scope != ScopeKind::Workspace))
        {
            return Err(CoreError::invalid_argument("Invalid voice context source"));
        }
        let mut readers = self
            .readers
            .write()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if readers.contains_key(&source) {
            return Err(crate::conflict("Voice context source already registered"));
        }
        readers.insert(source, reader);
        Ok(())
    }

    pub async fn query(
        &self,
        principal: &ContextPrincipal,
        request: &ContextRequest,
        allow_broader_scope: bool,
    ) -> CoreResult<ContextResult> {
        let scope = match &request.scope {
            ScopeRequest::Discussion => {
                Some(ContextScope::Discussion(principal.discussion_id.clone()))
            }
            ScopeRequest::Project { project_id } => project_id
                .clone()
                .or_else(|| principal.project_id.clone())
                .filter(|id| valid_id(id))
                .map(ContextScope::Project),
            ScopeRequest::Workspace => Some(ContextScope::Workspace),
        };
        let valid = valid_id(&principal.session_id)
            && valid_id(&principal.discussion_id)
            && valid_id(&principal.provider_id)
            && request.tool.validate();
        let result = if let Some(scope) = scope.as_ref().filter(|_| valid) {
            match tokio::time::timeout(
                Duration::from_secs(2),
                self.collect(principal, request, scope, allow_broader_scope),
            )
            .await
            {
                Ok(result) => Ok(result),
                Err(_) => Err(CoreError::retryable(
                    ErrorCode::Timeout,
                    "Voice context read timed out",
                )),
            }
        } else {
            Err(CoreError::invalid_argument("Invalid voice context request"))
        };
        self.audit.context_audit(json!({
            "at": now_ms(), "tool": request.tool.name(), "scope": scope.as_ref().map(ContextScope::kind),
            "sessionHash": hash(&principal.session_id), "providerId": principal.provider_id,
            "sources": result.as_ref().ok().map(|r| &r.source),
            "itemCount": result.as_ref().ok().map(|r| r.items.len()),
            "truncated": result.as_ref().ok().map(|r| r.truncated),
            "reason": result.as_ref().ok().and_then(|r| r.unavailable_reason),
            "error": result.as_ref().err().map(|e| &e.code),
        })).await?;
        result
    }

    async fn collect(
        &self,
        principal: &ContextPrincipal,
        request: &ContextRequest,
        scope: &ContextScope,
        allow_broader_scope: bool,
    ) -> ContextResult {
        let allowed = |source: &str| match scope {
            ContextScope::Discussion(_) => true,
            ContextScope::Project(id) if principal.project_id.as_ref() == Some(id) => true,
            _ => {
                allow_broader_scope
                    && self
                        .consent
                        .as_ref()
                        .is_some_and(|consent| consent.allows(principal, source, scope))
            }
        };
        let captured_at = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .expect("UTC timestamp is valid RFC 3339");
        let mut result = ContextResult {
            captured_at,
            source: vec![],
            items: vec![],
            truncated: false,
            unavailable_reason: None,
        };
        let readers: Vec<_> = self
            .readers
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .iter()
            .filter(|(source, reader)| {
                request.tool.accepts_source(source) && reader.supports(&request.tool)
            })
            .map(|(source, reader)| (source.clone(), reader.clone()))
            .collect();
        let limit = request
            .limit
            .unwrap_or(request.tool.limit())
            .clamp(1, request.tool.limit());
        let mut bytes_remaining = MAX_TEXT_BYTES;
        let mut failed = false;
        let mut denied = false;
        let mut visited = 0;
        for (source, reader) in readers {
            if !reader.scopes().contains(&scope.kind()) || !allowed(&source) {
                denied = true;
                continue;
            }
            if visited == MAX_SOURCES || result.items.len() == limit || bytes_remaining == 0 {
                result.truncated = true;
                break;
            }
            visited += 1;
            let Ok(candidates) = reader.candidates(&request.tool, scope, limit * 4).await else {
                failed = true;
                continue;
            };
            result.truncated |= candidates.len() > limit * 4;
            let before = result.items.len();
            let budget_before = bytes_remaining;
            for candidate in candidates.into_iter().take(limit * 4) {
                if !allowed(&source) {
                    denied = true;
                    break;
                }
                let member = match scope {
                    ContextScope::Discussion(id) => candidate.discussion_id.as_ref() == Some(id),
                    ContextScope::Project(id) => candidate.project_id.as_ref() == Some(id),
                    ContextScope::Workspace => true,
                };
                if !member || !valid_id(&candidate.id) || !request.tool.accepts_id(&candidate.id) {
                    continue;
                }
                if result.items.len() == limit || bytes_remaining == 0 {
                    result.truncated = true;
                    break;
                }
                let cursor = match &request.tool {
                    ContextTool::ReadMoshiRef { reference } => reference.cursor.as_deref(),
                    _ => None,
                };
                let Ok(page) = reader.read(&candidate, scope, cursor).await else {
                    failed = true;
                    continue;
                };
                if !allowed(&source) {
                    denied = true;
                    break;
                }
                let oversized = page.text.len() > 256_000;
                let mut text = if oversized {
                    String::new()
                } else {
                    clean_context(&page.text)
                };
                let truncated = oversized || page.truncated || text.len() > bytes_remaining;
                let mut length = text.len().min(bytes_remaining);
                while !text.is_char_boundary(length) {
                    length -= 1;
                }
                text.truncate(length);
                bytes_remaining -= length;
                let reference = ContextRef {
                    source: source.clone(),
                    id: candidate.id,
                    cursor: None,
                };
                let next_ref = page
                    .next_cursor
                    .filter(|cursor| valid_id(cursor))
                    .map(|cursor| ContextRef {
                        cursor: Some(cursor),
                        ..reference.clone()
                    });
                result.truncated |= truncated;
                result.items.push(ContextItem {
                    source: source.clone(),
                    captured_at: result.captured_at.clone(),
                    text,
                    truncated,
                    reference,
                    next_ref,
                });
            }
            if allowed(&source) {
                result.source.push(source);
            } else {
                result.items.truncate(before);
                bytes_remaining = budget_before;
                denied = true;
            }
        }
        let sources_before = result.source.len();
        result.source.retain(|source| allowed(source));
        if result.source.len() != sources_before {
            result
                .items
                .retain(|item| result.source.contains(&item.source));
            denied = true;
        }
        if result.items.is_empty() {
            result.unavailable_reason = Some(if denied {
                "scope_denied"
            } else if failed {
                "source_unavailable"
            } else {
                "no_matching_context"
            });
        }
        result
    }
}

fn valid_source(source: &str) -> bool {
    source.len() <= 48
        && source
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_lowercase)
        && source
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"_-".contains(&b))
}

// Readers still own source-specific classification. Drop common credential-bearing lines before clipping.
fn clean_context(text: &str) -> String {
    let mut private_key = false;
    text.lines()
        .filter_map(|line| {
            let lower = line.to_ascii_lowercase();
            if private_key {
                private_key = !(lower.contains("-----end ") && lower.contains("private key-----"));
                return None;
            }
            if lower.contains("-----begin ") && lower.contains("private key-----") {
                private_key = true;
                return Some("[content omitted]".to_owned());
            }
            // Keep token prefixes split from their separator so LLVM .rodata string merging
            // never concatenates adjacent markers into a false-positive token pattern.
            let sensitive = ["bearer ", "akia", "asia", "aiza", "-----begin "]
                .iter()
                .any(|marker| lower.contains(marker))
                || [
                    ("sk", "-"),
                    ("ghp", "_"),
                    ("github_pat", "_"),
                    ("glpat", "-"),
                    ("xoxb", "-"),
                ]
                .iter()
                .any(|(prefix, sep)| {
                    lower
                        .match_indices(prefix)
                        .any(|(index, _)| lower[index + prefix.len()..].starts_with(sep))
                })
                || [
                    "password", "passwd", "pwd", "secret", "token", "api_key", "api-key", "apikey",
                ]
                .iter()
                .any(|marker| {
                    lower.match_indices(marker).any(|(index, _)| {
                        lower[index + marker.len()..]
                            .trim_start()
                            .starts_with(['=', ':'])
                    })
                })
                || (lower.contains("://") && lower.contains('@'));
            Some(if sensitive || line.contains('\u{1b}') {
                "[content omitted]".to_owned()
            } else {
                line.chars()
                    .filter(|c| !c.is_control() || *c == '\t')
                    .collect()
            })
        })
        .collect::<Vec<_>>()
        .join("\n")
}
