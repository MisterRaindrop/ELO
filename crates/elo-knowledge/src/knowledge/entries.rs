use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{Error, Result, parsers::parse_date, pr_distill::PrLessonMetadata, prefix, re};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    #[default]
    Experience,
    Skill,
    Report,
}

impl EntryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Experience => "experience",
            Self::Skill => "skill",
            Self::Report => "report",
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub kind: EntryKind,
    pub path: String,
    pub title: String,
    pub tags: Vec<String>,
    pub keywords: Vec<String>,
    pub hosts: Vec<String>,
    pub project: Option<String>,
    pub created: i64,
    pub updated: i64,
    pub sources: Vec<String>,
    pub status: String,
    pub name: Option<String>,
    pub description: Option<String>,
    pub signature: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr_lesson: Option<PrLessonMetadata>,
    pub proposed_by: Option<String>,
    pub from: Option<i64>,
    pub to: Option<i64>,
    pub body: String,
}

pub fn parse_front_matter(text: &str) -> (Map<String, Value>, String) {
    let text = text.replace("\r\n", "\n");
    let Some(rest) = text.strip_prefix("---\n") else {
        return (Map::new(), text);
    };
    let mut header = rest.split_inclusive('\n');
    let mut meta = Map::new();
    let mut list: Option<String> = None;
    let mut body_offset = 4;
    for line in &mut header {
        body_offset += line.len();
        let line = line.trim_end_matches('\n');
        if line == "---" {
            meta.entry("keywords").or_insert_with(|| json!([]));
            return (meta, text[body_offset..].to_owned());
        }
        if let Some(item) = line
            .trim_start()
            .strip_prefix("- ")
            .filter(|item| !item.trim().is_empty())
            && let Some(key) = &list
        {
            let value = parse_value(item.trim());
            let field = meta.entry(key.clone()).or_insert(Value::Null);
            if !field.is_array() {
                *field = json!([]);
            }
            if let Some(array) = field.as_array_mut() {
                array.push(if value.is_string() {
                    value
                } else {
                    json!(item.trim())
                });
            }
            continue;
        }
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        list = None;
        if let Some(capture) = re!(r"^([A-Za-z_][\w-]*):\s?(.*)$").captures(line) {
            let key = &capture[1];
            if key == "__proto__" {
                continue;
            }
            let raw = capture[2].trim();
            if raw.is_empty() {
                list = Some(key.into());
            }
            meta.insert(key.into(), parse_value(raw));
        }
    }
    (Map::new(), text)
}

fn parse_value(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or_else(|_| json!(raw.trim_matches(['\'', '"'])))
}

pub fn time_value(value: &Value) -> Option<i64> {
    value.as_i64().or_else(|| {
        value
            .as_str()
            .and_then(|s| s.trim().parse().ok().or_else(|| parse_date(s.trim())))
    })
}

fn date_string(ms: i64) -> Result<String> {
    let date = OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000)
        .map_err(|_| Error::Invalid("Invalid entry timestamp".into()))?;
    let time = date
        .format(&Rfc3339)
        .map_err(|_| Error::Invalid("Invalid entry timestamp".into()))?;
    let text = time.trim_end_matches('Z');
    let (whole, fractional) = text.split_once('.').unwrap_or((text, ""));
    let padded = format!("{fractional:0<3}");
    Ok(format!("{whole}.{}Z", &padded[..3]))
}

pub fn string_list(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect(),
        Value::String(text) => text
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    }
}

pub fn entry_from_file(path: &str, text: &str) -> Option<Entry> {
    let (kind, id) = if path.starts_with("skills/") {
        let id = path.strip_suffix("/SKILL.md")?;
        if id.split('/').count() != 2 {
            return None;
        }
        (EntryKind::Skill, id)
    } else {
        let kind = match path.split('/').next()? {
            "experience" => EntryKind::Experience,
            "reports" => EntryKind::Report,
            _ => return None,
        };
        (kind, path.strip_suffix(".md")?)
    };
    if !safe_id(id) {
        return None;
    }
    let (meta, body) = parse_front_matter(text);
    let get = |key: &str| meta.get(key).unwrap_or(&Value::Null);
    let field = |key: &str| {
        get(key)
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    };
    let created = time_value(get("created")).unwrap_or(0);
    Some(Entry {
        id: id.into(),
        path: path.into(),
        kind,
        body,
        title: field("title")
            .or_else(|| field("description"))
            .unwrap_or_else(|| id.rsplit('/').next().unwrap_or(id).into()),
        tags: string_list(get("tags")),
        keywords: string_list(get("keywords")),
        hosts: string_list(get("hosts")),
        project: field("project"),
        created,
        updated: time_value(get("updated")).unwrap_or(created),
        sources: string_list(get("sources")),
        status: field("status").unwrap_or_else(|| "active".into()),
        name: field("name"),
        description: field("description"),
        signature: field("signature"),
        pr_lesson: serde_json::from_value(get("prLesson").clone()).ok(),
        proposed_by: field("proposedBy").or_else(|| field("proposed_by")),
        from: time_value(get("from")),
        to: time_value(get("to")),
    })
}

pub fn serialize_entry(entry: &Entry) -> Result<String> {
    let fields = [
        ("id", json!(entry.id)),
        ("name", json!(entry.name)),
        ("description", json!(entry.description)),
        ("title", json!(entry.title)),
        ("kind", json!(entry.kind)),
        ("tags", json!(entry.tags)),
        (
            "keywords",
            if entry.keywords.is_empty() {
                Value::Null
            } else {
                json!(entry.keywords)
            },
        ),
        ("hosts", json!(entry.hosts)),
        ("project", json!(entry.project)),
        ("created", json!(date_string(entry.created)?)),
        ("updated", json!(date_string(entry.updated)?)),
        ("from", json!(entry.from.map(date_string).transpose()?)),
        ("to", json!(entry.to.map(date_string).transpose()?)),
        ("sources", json!(entry.sources)),
        ("signature", json!(entry.signature)),
        ("prLesson", json!(entry.pr_lesson)),
        ("proposedBy", json!(entry.proposed_by)),
        ("status", json!(entry.status)),
    ];
    let mut text = String::from("---\n");
    for (key, value) in fields {
        if !value.is_null() {
            text.push_str(&format!("{key}: {value}\n"));
        }
    }
    text.push_str("---\n");
    text.push_str(entry.body.replace("\r\n", "\n").trim_end());
    text.push('\n');
    Ok(text)
}

pub fn safe_id(id: &str) -> bool {
    matches!(
        id.split_once('/').map(|(kind, _)| kind),
        Some("experience" | "skills" | "reports")
    ) && id.encode_utf16().count() <= 300
        && id.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.ends_with(['.', ' '])
                && !part.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
                && !part.chars().any(char::is_control)
                && !reserved_name(part)
        })
}

pub(crate) fn reserved_name(name: &str) -> bool {
    re!(r"(?i)^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)").is_match(name)
}

pub fn entry_path(id: &str) -> String {
    if id.starts_with("skills/") {
        format!("{id}/SKILL.md")
    } else {
        format!("{id}.md")
    }
}

pub fn hash(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

pub fn slugify(text: &str, max: usize) -> String {
    let mut slug = String::new();
    for ch in normalize(text).chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ('㐀'..='鿿').contains(&ch) {
            slug.push(ch);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
        if slug.chars().count() >= max {
            break;
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        format!("entry-{}", &hash(text)[..8])
    } else if reserved_name(slug) {
        format!("{slug}-entry")
    } else {
        slug.into()
    }
}

pub fn project_segment(project: Option<&str>) -> String {
    project.filter(|s| !s.is_empty()).map_or_else(
        || "general".into(),
        |name| {
            let name = name.strip_suffix(".git").unwrap_or(name);
            let parts = name
                .split(['\\', '/', ':'])
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>();
            slugify(&parts[parts.len().saturating_sub(2)..].join("-"), 60)
        },
    )
}

pub fn normalize(text: &str) -> String {
    // Compatibility folds for full-width aliases and Latin ligatures commonly used in search.
    if text.is_ascii() {
        return text.to_ascii_lowercase();
    }
    let mut result = String::with_capacity(text.len());
    for ch in text.chars() {
        push_normalized(&mut result, ch);
    }
    result
}

fn push_normalized(result: &mut String, ch: char) {
    match ch {
        '！'..='～' => result.extend(
            char::from_u32(ch as u32 - 0xFEE0)
                .expect("ASCII")
                .to_lowercase(),
        ),
        '\u{3000}' | '\u{a0}' => result.push(' '),
        'ﬀ' => result.push_str("ff"),
        'ﬁ' => result.push_str("fi"),
        'ﬂ' => result.push_str("fl"),
        'ﬃ' => result.push_str("ffi"),
        'ﬄ' => result.push_str("ffl"),
        'ﬅ' | 'ﬆ' => result.push_str("st"),
        _ => result.extend(ch.to_lowercase()),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub id: String,
    pub kind: EntryKind,
    pub title: String,
    pub path: String,
    pub tags: Vec<String>,
    pub keywords: Vec<String>,
    pub project: Option<String>,
    pub updated: i64,
    pub score: f64,
    pub snippet: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub is_pending: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
}

pub fn search_entries<'a>(
    entries: impl IntoIterator<Item = &'a Entry>,
    query: &str,
    project: Option<&str>,
    max: usize,
) -> Vec<SearchHit> {
    let query = normalize(query);
    let project = project.filter(|s| !s.is_empty()).map(normalize);
    let mut seen = HashSet::new();
    let terms: Vec<_> = query
        .split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | '、' | ';'))
        .filter(|term| !term.is_empty() && seen.insert(*term))
        .take(12)
        .collect();
    if terms.is_empty() {
        return Vec::new();
    }
    let words: HashSet<_> = re!(r"[a-z0-9]+(?:[_./-]+[a-z0-9]+)*")
        .find_iter(&query)
        .map(|found| found.as_str())
        .filter(|s| s.len() >= 2)
        .collect();
    let grams: HashSet<_> = han_bigrams(&query).collect();
    let mut strict = Vec::new();
    let mut fallback = Vec::new();
    for entry in entries {
        if project
            .as_ref()
            .is_some_and(|project| normalize(entry.project.as_deref().unwrap_or("")) != *project)
        {
            continue;
        }
        let title = normalize(&entry.title);
        let keywords: Vec<_> = entry
            .keywords
            .iter()
            .map(|s| normalize(s))
            .filter(|s| !s.is_empty())
            .collect();
        let tags: Vec<_> = entry.tags.iter().map(|s| normalize(s)).collect();
        let extra = normalize(&format!(
            "{} {} {} {}",
            entry.name.as_deref().unwrap_or(""),
            entry.description.as_deref().unwrap_or(""),
            entry.project.as_deref().unwrap_or(""),
            entry.id
        ));
        let body = normalize(&entry.body);
        let weight = |term: &str| {
            usize::from(title.contains(term)) * 6
                + usize::from(keywords.iter().any(|s| s.contains(term))) * 5
                + usize::from(tags.iter().any(|s| s.contains(term))) * 4
                + usize::from(extra.contains(term)) * 2
                + body.matches(term).take(5).count()
        };
        let hit = |score: f64, matches: &[&str]| {
            let offset = matches.iter().filter_map(|term| body.find(term)).min();
            (entry, score, offset)
        };
        let mut matched = Vec::new();
        let mut direct_score = 0;
        for &term in &terms {
            let score = weight(term);
            if score > 0 {
                matched.push(term);
                direct_score += score;
            }
        }
        let direct_score = direct_score as f64;
        if matched.len() == terms.len() {
            strict.push(hit(direct_score, &matched));
            continue;
        }
        if !strict.is_empty() {
            continue;
        }
        let aliases: Vec<_> = keywords
            .iter()
            .filter(|word| keyword_present(&query, word))
            .map(String::as_str)
            .collect();
        let word_matches: Vec<_> = words
            .iter()
            .copied()
            .filter(|word| weight(word) > 0)
            .collect();
        let matched_grams: Vec<_> = if grams.is_empty() {
            Vec::new()
        } else {
            let fields = std::iter::once(&title)
                .chain(&tags)
                .chain(&keywords)
                .chain(std::iter::once(&body));
            let mut found = HashSet::new();
            for gram in fields.flat_map(|field| han_bigrams(field)) {
                if let Some(&term) = grams.get(gram) {
                    found.insert(term);
                    if found.len() == grams.len() {
                        break;
                    }
                }
            }
            found.into_iter().collect()
        };
        if matched.is_empty()
            && aliases.is_empty()
            && word_matches.is_empty()
            && (matched_grams.is_empty() || matched_grams.len() < 2.min(grams.len()))
        {
            continue;
        }
        let word_weight = word_matches.iter().map(|word| weight(word)).sum::<usize>() as f64
            * word_matches.len() as f64
            / words.len().max(1) as f64;
        let score = (direct_score * matched.len() as f64 / terms.len() as f64).max(word_weight)
            + 8.0 * matched_grams.len() as f64 / grams.len().max(1) as f64
            + (aliases.len().min(3) * 5) as f64;
        let matches = [matched, aliases, word_matches, matched_grams].concat();
        fallback.push(hit(score, &matches));
    }
    let mut hits = if strict.is_empty() { fallback } else { strict };
    hits.sort_by(|(a, a_score, _), (b, b_score, _)| {
        b_score
            .total_cmp(a_score)
            .then(b.updated.cmp(&a.updated))
            .then(a.id.cmp(&b.id))
    });
    hits.into_iter()
        .take(max.max(1))
        .map(|(entry, score, offset)| SearchHit {
            id: entry.id.clone(),
            kind: entry.kind,
            title: entry.title.clone(),
            path: entry.path.clone(),
            tags: entry.tags.clone(),
            keywords: entry.keywords.clone(),
            project: entry.project.clone(),
            updated: entry.updated,
            score,
            snippet: snippet(&entry.body, offset),
            is_pending: false,
            pending_id: None,
            pending_action: None,
            target_id: None,
        })
        .collect()
}

fn keyword_present(query: &str, keyword: &str) -> bool {
    if keyword.chars().count() < 2 {
        return false;
    }
    if re!(r"\p{Han}").is_match(keyword) {
        return query.contains(keyword);
    }
    let word = |ch: char| ch.is_ascii_alphanumeric() || ch == '_';
    query.match_indices(keyword).any(|(at, _)| {
        !query[..at].ends_with(word) && !query[at + keyword.len()..].starts_with(word)
    })
}

fn han_bigrams(text: &str) -> impl Iterator<Item = &str> {
    re!(r"\p{Han}{2,}").find_iter(text).flat_map(|run| {
        let run = run.as_str();
        run.char_indices()
            .zip(run.char_indices().skip(1))
            .map(move |((start, _), (end, ch))| &run[start..end + ch.len_utf8()])
    })
}

fn snippet(text: &str, offset: Option<usize>) -> String {
    let Some(at) = offset else {
        return flatten(prefix(text, 160));
    };
    let original = if text.is_ascii() {
        at
    } else {
        let mut folded = String::new();
        let mut len = 0;
        text.char_indices()
            .find_map(|(index, ch)| {
                folded.clear();
                push_normalized(&mut folded, ch);
                len += folded.len();
                (len > at).then_some(index)
            })
            .unwrap_or(0)
    };
    let start = text[..original]
        .char_indices()
        .rev()
        .nth(79)
        .map_or(0, |(at, _)| at);
    let end = text[original..]
        .char_indices()
        .nth(80)
        .map_or(text.len(), |(at, _)| original + at);
    format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        flatten(&text[start..end]),
        if end < text.len() { "…" } else { "" }
    )
}

fn flatten(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn query_terms(query: &str) -> HashSet<String> {
    let mut terms = HashSet::new();
    for term in
        normalize(query).split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | '、' | ';'))
    {
        if !term.is_empty() && terms.len() < 12 {
            terms.insert(term.to_owned());
        }
    }
    terms
}

pub fn title_similarity(left: &str, right: &str) -> f64 {
    let grams = |value: &str| {
        let clean = normalize(value);
        let chars: Vec<_> = re!(r"[\s\p{P}]+").replace_all(&clean, "").chars().collect();
        if chars.len() == 1 {
            return HashSet::from([(chars[0], '\0')]);
        }
        chars
            .windows(2)
            .map(|chars| (chars[0], chars[1]))
            .collect::<HashSet<_>>()
    };
    let left = grams(left);
    let right = grams(right);
    let shared = left.intersection(&right).count();
    shared as f64 / (left.len() + right.len() - shared).max(1) as f64
}
