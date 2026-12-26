use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs::{File, Metadata};
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::{Date, OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};

use crate::read_bounded_line;

mod pricing;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Claude,
    Codex,
    #[serde(alias = "google")]
    Gemini,
    Opencode,
}

/// Input and output are billable totals. Cached tokens are included in input,
/// and reasoning tokens are included in output.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cache_write_1h: u64,
    pub reasoning: u64,
    pub total: u64,
}

macro_rules! token_fields {
    ($function:expr, $a:expr, $b:expr) => {
        Self {
            input: $function($a.input, $b.input),
            output: $function($a.output, $b.output),
            cache_read: $function($a.cache_read, $b.cache_read),
            cache_write: $function($a.cache_write, $b.cache_write),
            cache_write_1h: $function($a.cache_write_1h, $b.cache_write_1h),
            reasoning: $function($a.reasoning, $b.reasoning),
            total: $function($a.total, $b.total),
        }
    };
}

impl Tokens {
    fn add(self, other: Self) -> Self {
        token_fields!(u64::saturating_add, self, other)
    }

    fn difference(self, other: Self) -> Self {
        token_fields!(u64::saturating_sub, self, other)
    }

    fn component_max(self, other: Self) -> Self {
        token_fields!(u64::max, self, other)
    }

    fn combined(
        input: u64,
        output: u64,
        read: u64,
        write: u64,
        write_1h: u64,
        reasoning: u64,
    ) -> Self {
        let input = input.saturating_add(read).saturating_add(write);
        Self {
            input,
            output,
            cache_read: read,
            cache_write: write,
            cache_write_1h: write_1h.min(write),
            reasoning: reasoning.min(output),
            total: input.saturating_add(output),
        }
    }

    fn consistent(mut self) -> Self {
        self.cache_read = self.cache_read.min(self.input);
        self.cache_write = self.cache_write.min(self.input - self.cache_read);
        self.cache_write_1h = self.cache_write_1h.min(self.cache_write);
        self.reasoning = self.reasoning.min(self.output);
        self.total = self.total.max(self.input.saturating_add(self.output));
        self
    }
}

#[derive(Debug, Clone)]
pub struct UsageEvent {
    pub provider: Provider,
    pub model: String,
    pub day: Date,
    pub tokens: Tokens,
    pub recorded_cost_usd: Option<f64>,
    pub request_context_known: bool,
    key: Option<String>,
    opencode_message: Option<String>,
    opencode_step: bool,
}

#[derive(Debug, Default)]
pub struct ParsedUsage {
    pub events: Vec<UsageEvent>,
    pub skipped_lines: usize,
}

#[derive(Default)]
struct Context {
    model: String,
    session: Option<String>,
    turn: Option<String>,
    codex_totals: Option<Tokens>,
    time: Option<OffsetDateTime>,
    opencode_models: HashMap<String, String>,
    opencode_times: HashMap<String, OffsetDateTime>,
}

fn count(value: &Value) -> u64 {
    value.as_u64().unwrap_or(0)
}

fn string(value: &Value) -> Option<&str> {
    value.as_str().filter(|value| !value.trim().is_empty())
}

fn first_str<'a>(items: &[&'a Value]) -> Option<&'a str> {
    items.iter().find_map(|value| string(value))
}

fn stamp(value: &Value) -> Option<OffsetDateTime> {
    if let Some(text) = value.as_str() {
        if let Ok(stamp) = OffsetDateTime::parse(text, &Rfc3339) {
            return Some(stamp.to_offset(UtcOffset::UTC));
        }
        if text.len() >= 19
            && text.as_bytes().get(10) == Some(&b'T')
            && !text[11..].contains(['+', '-'])
        {
            return OffsetDateTime::parse(&format!("{text}Z"), &Rfc3339).ok();
        }
    }
    let raw = value.as_i64()?;
    if raw.unsigned_abs() >= 100_000_000_000 {
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(raw) * 1_000_000).ok()
    } else {
        OffsetDateTime::from_unix_timestamp(raw).ok()
    }
}

impl UsageEvent {
    fn new(
        provider: Provider,
        at: OffsetDateTime,
        model: &str,
        tokens: Tokens,
        key: Option<String>,
    ) -> Self {
        Self {
            provider,
            model: model.trim().chars().take(160).collect(),
            day: at.date(),
            tokens: tokens.consistent(),
            key,
            recorded_cost_usd: None,
            request_context_known: true,
            opencode_message: None,
            opencode_step: false,
        }
    }

    fn merge_snapshot(&mut self, other: &Self) {
        self.tokens = self.tokens.component_max(other.tokens).consistent();
        self.recorded_cost_usd = match (self.recorded_cost_usd, other.recorded_cost_usd) {
            (Some(old), Some(new)) => Some(old.max(new)),
            (old, new) => old.or(new),
        };
        if self.model.is_empty() {
            self.model.clone_from(&other.model);
        }
    }
}

pub fn parse_jsonl(provider: Provider, reader: impl BufRead) -> io::Result<ParsedUsage> {
    parse_usage(provider, reader, "")
}

fn parse_usage(
    provider: Provider,
    mut reader: impl BufRead,
    source: &str,
) -> io::Result<ParsedUsage> {
    let mut context = Context {
        session: (!source.is_empty()).then(|| source.to_owned()),
        ..Default::default()
    };
    let mut parsed = ParsedUsage::default();
    let mut line = Vec::new();
    while let Some(allowed) = read_bounded_line(&mut reader, &mut line, 4 * 1024 * 1024)? {
        if !allowed {
            parsed.skipped_lines += 1;
            continue;
        }
        let value: Value = match serde_json::from_slice(&line) {
            Ok(value) => value,
            Err(_) if line.iter().all(u8::is_ascii_whitespace) => continue,
            Err(_) => {
                parsed.skipped_lines += 1;
                continue;
            }
        };
        let event = match provider {
            Provider::Claude => claude_event(&value),
            Provider::Codex => codex_event(&value, &mut context),
            Provider::Gemini => {
                if let Some(messages) = value["messages"].as_array() {
                    gemini_context(&value, &mut context);
                    for item in messages {
                        if let Some(event) = gemini_event(item, &mut context) {
                            parsed.events.push(event);
                        }
                    }
                    None
                } else {
                    gemini_event(&value, &mut context)
                }
            }
            Provider::Opencode => opencode_event(&value, &mut context),
        };
        if let Some(event) = event {
            parsed.events.push(event);
        }
    }
    if provider == Provider::Opencode {
        apply_opencode_models(&mut parsed.events, context.opencode_models);
    }
    parsed.events = deduplicate(parsed.events);
    Ok(parsed)
}

fn claude_event(value: &Value) -> Option<UsageEvent> {
    if value["type"] != "assistant" {
        return None;
    }
    let message = &value["message"];
    let usage = &message["usage"];
    let write_5m = count(&usage["cache_creation"]["ephemeral_5m_input_tokens"]);
    let write_1h = count(&usage["cache_creation"]["ephemeral_1h_input_tokens"]);
    let tokens = Tokens::combined(
        count(&usage["input_tokens"]),
        count(&usage["output_tokens"]),
        count(&usage["cache_read_input_tokens"]),
        count(&usage["cache_creation_input_tokens"]).max(write_5m.saturating_add(write_1h)),
        write_1h,
        0,
    );
    if tokens.total == 0 {
        return None;
    }
    let key = if let Some(id) = string(&message["id"]) {
        Some(format!(
            "message:{id}:{}",
            string(&value["requestId"]).unwrap_or("")
        ))
    } else {
        string(&value["uuid"]).map(|id| format!("uuid:{id}"))
    };
    Some(UsageEvent::new(
        Provider::Claude,
        stamp(&value["timestamp"])?,
        string(&message["model"]).unwrap_or(""),
        tokens,
        key,
    ))
}

fn codex_raw(value: &Value) -> Option<Tokens> {
    if !value.is_object() {
        return None;
    }
    let input = count(&value["input_tokens"]);
    let output = count(&value["output_tokens"]);
    let read = value["cached_input_tokens"]
        .as_u64()
        .unwrap_or_else(|| count(&value["cache_read_input_tokens"]));
    Some(Tokens {
        input,
        output,
        cache_read: read,
        reasoning: count(&value["reasoning_output_tokens"]),
        total: count(&value["total_tokens"]).max(input.saturating_add(output)),
        ..Default::default()
    })
}

fn codex_model(value: &Value) -> Option<&str> {
    first_str(&[
        &value["model"],
        &value["model_name"],
        &value["info"]["model"],
        &value["info"]["model_name"],
        &value["info"]["metadata"]["model"],
        &value["metadata"]["model"],
    ])
}

fn codex_event(value: &Value, context: &mut Context) -> Option<UsageEvent> {
    let payload = &value["payload"];
    match value["type"].as_str()? {
        "session_meta" | "turn_context" => {
            if let Some(model) = codex_model(payload) {
                context.model = model.into();
            }
            if let Some(turn) = string(&payload["turn_id"]) {
                context.turn = Some(turn.into());
            }
            return None;
        }
        "event_msg" => {
            if matches!(
                payload["type"].as_str(),
                Some("task_started" | "turn_started")
            ) {
                context.turn = string(&payload["turn_id"]).map(str::to_owned);
            }
            if payload["type"] != "token_count" {
                return None;
            }
        }
        _ => return None,
    }
    let at = stamp(&value["timestamp"])?;
    let total = codex_raw(&payload["info"]["total_token_usage"]);
    let last = codex_raw(&payload["info"]["last_token_usage"]);
    let prior = context.codex_totals;
    let delta = match (total, last, prior) {
        (Some(total), _, Some(prior)) if total == prior => return None,
        (Some(total), Some(last), Some(prior))
            if total != total.component_max(prior)
                && (u128::from(total.total) * 100 >= u128::from(prior.total) * 98
                    || u128::from(total.total) + u128::from(last.total) * 2
                        >= u128::from(prior.total)) =>
        {
            return None;
        }
        (Some(total), Some(last), _) => {
            context.codex_totals = Some(total);
            last
        }
        (Some(total), None, previous) => {
            context.codex_totals = Some(total);
            let old = previous.unwrap_or_default();
            if total != total.component_max(old) {
                return None;
            }
            total.difference(old)
        }
        (None, Some(last), previous) => {
            context.codex_totals = previous.map(|old| old.add(last));
            last
        }
        _ => return None,
    };
    if delta.total == 0 && delta.input == 0 && delta.output == 0 {
        return None;
    }
    let identity = if total.is_some() {
        context.turn.as_deref()
    } else {
        None
    };
    let at_identity = value["timestamp"].to_string();
    let key = format!("{}:{total:?}:{last:?}", identity.unwrap_or(&at_identity));
    let mut event = UsageEvent::new(
        Provider::Codex,
        at,
        codex_model(payload).unwrap_or(&context.model),
        delta,
        Some(key),
    );
    event.request_context_known = last.is_some();
    Some(event)
}

fn gemini_context(value: &Value, context: &mut Context) {
    if let Some(session) = string(&value["sessionId"]) {
        context.session = Some(session.into());
    }
    if let Some(at) = stamp(&value["lastUpdated"]).or_else(|| stamp(&value["startTime"])) {
        context.time = Some(at);
    }
}

fn gemini_event(value: &Value, context: &mut Context) -> Option<UsageEvent> {
    if value["$set"].is_object() {
        gemini_context(&value["$set"], context);
        return None;
    }
    gemini_context(value, context);
    let raw = &value["tokens"];
    let metadata = &value["usageMetadata"];
    let tokens = if raw.is_object() {
        let input = count(&raw["input"]);
        let read = count(&raw["cached"]).min(input);
        let thoughts = count(&raw["thoughts"]);
        Tokens::combined(
            (input - read).saturating_add(count(&raw["tool"])),
            count(&raw["output"]).saturating_add(thoughts),
            read,
            0,
            0,
            thoughts,
        )
    } else if metadata.is_object() {
        let input = count(&metadata["promptTokenCount"]);
        let read = count(&metadata["cachedContentTokenCount"]).min(input);
        let thoughts = count(&metadata["thoughtsTokenCount"]);
        Tokens::combined(
            (input - read).saturating_add(count(&metadata["toolUsePromptTokenCount"])),
            count(&metadata["candidatesTokenCount"]).saturating_add(thoughts),
            read,
            0,
            0,
            thoughts,
        )
    } else {
        Tokens::combined(
            count(&value["input_tokens"]),
            count(&value["output_tokens"]),
            value["cache_read_tokens"]
                .as_u64()
                .unwrap_or_else(|| count(&value["cached_input_tokens"])),
            0,
            0,
            [
                &value["reasoning_tokens"],
                &value["thought_tokens"],
                &value["thoughts_tokens"],
            ]
            .into_iter()
            .find_map(Value::as_u64)
            .unwrap_or(0),
        )
    };
    if tokens.total == 0 {
        return None;
    }
    let at = stamp(&value["timestamp"])
        .or_else(|| stamp(&value["created_at"]))
        .or(context.time)?;
    let session = first_str(&[
        &value["conversation_id"],
        &value["session_id"],
        &value["sessionId"],
    ])
    .or(context.session.as_deref());
    let id = string(&value["id"]).map(str::to_owned).or_else(|| {
        value["step_index"]
            .as_u64()
            .map(|step| format!("step-{step}"))
    });
    let key = match (session, id) {
        (Some(session), Some(id)) => Some(format!("{session}:{id}")),
        (Some(session), None) => Some(format!("{session}:{at}:{tokens:?}")),
        (None, id) => id,
    };
    Some(UsageEvent::new(
        Provider::Gemini,
        at,
        first_str(&[&value["model"], &value["modelVersion"]]).unwrap_or(""),
        tokens,
        key,
    ))
}

fn opencode_event(value: &Value, context: &mut Context) -> Option<UsageEvent> {
    let part = &value["part"];
    let properties = &value["properties"];
    let info = &properties["info"];
    let (record, step) = match value["type"].as_str() {
        Some("step_finish" | "step-finish") if part.is_object() => (part, true),
        Some("step_finish" | "step-finish") => (value, true),
        Some("message.part.updated") if properties["part"]["type"] == "step-finish" => {
            (&properties["part"], true)
        }
        Some("message.updated") if info["role"] == "assistant" => (info, false),
        _ if value["role"] == "assistant" => (value, false),
        _ => return None,
    };
    let message = if step {
        string(&record["messageID"])
    } else {
        string(&record["id"])
    }
    .map(str::to_owned);
    let raw_model = first_str(&[&record["modelID"], &record["model"], &value["model"]]);
    let vendor = first_str(&[&record["providerID"], &value["providerID"]]);
    let model = match (raw_model, vendor) {
        (Some(model), Some(vendor)) if !model.contains('/') => format!("{vendor}/{model}"),
        (Some(model), _) => model.to_owned(),
        _ => String::new(),
    };
    if let Some(message) = &message
        && !model.is_empty()
    {
        context
            .opencode_models
            .insert(message.clone(), model.clone());
    }
    let raw = &record["tokens"];
    let tokens = Tokens::combined(
        count(&raw["input"]),
        count(&raw["output"]).saturating_add(count(&raw["reasoning"])),
        count(&raw["cache"]["read"]),
        count(&raw["cache"]["write"]),
        0,
        count(&raw["reasoning"]),
    );
    let cost = record["cost"]
        .as_f64()
        .filter(|cost| cost.is_finite() && *cost >= 0.0);
    let at = stamp(&value["timestamp"])
        .or_else(|| stamp(&record["timestamp"]))
        .or_else(|| stamp(&record["time"]["completed"]))
        .or_else(|| stamp(&record["time"]["created"]))
        .or_else(|| {
            message
                .as_ref()
                .and_then(|id| context.opencode_times.get(id).copied())
        })?;
    if !step && let Some(message) = &message {
        context.opencode_times.insert(message.clone(), at);
    }
    if tokens.total == 0 && cost.is_none_or(|cost| cost == 0.0) {
        return None;
    }
    let key =
        string(&record["id"]).map(|id| format!("{}:{id}", if step { "step" } else { "message" }));
    let mut event = UsageEvent::new(Provider::Opencode, at, &model, tokens, key);
    event.recorded_cost_usd = cost;
    event.opencode_message = message;
    event.opencode_step = step;
    Some(event)
}

fn apply_opencode_models(events: &mut [UsageEvent], models: HashMap<String, String>) {
    for event in events {
        if event.model.is_empty()
            && let Some(model) = event
                .opencode_message
                .as_ref()
                .and_then(|key| models.get(key))
        {
            event.model.clone_from(model);
        }
    }
}

fn deduplicate(events: Vec<UsageEvent>) -> Vec<UsageEvent> {
    // OpenCode's assistant snapshots retain the latest step's token counts
    // but accumulate cost. Use individual step records when the log has them.
    let steps: BTreeSet<_> = events
        .iter()
        .filter(|event| event.opencode_step)
        .filter_map(|event| event.opencode_message.clone())
        .collect();
    let models: HashMap<_, _> = events
        .iter()
        .filter(|event| event.provider == Provider::Opencode && !event.model.is_empty())
        .filter_map(|event| Some((event.opencode_message.clone()?, event.model.clone())))
        .collect();
    let mut keyed = HashMap::new();
    let mut unique: Vec<UsageEvent> = Vec::new();
    for mut event in events {
        if !event.opencode_step
            && event
                .opencode_message
                .as_ref()
                .is_some_and(|id| steps.contains(id))
        {
            continue;
        }
        if event.model.is_empty()
            && let Some(model) = event
                .opencode_message
                .as_ref()
                .and_then(|id| models.get(id))
        {
            event.model.clone_from(model);
        }
        if let Some(key) = &event.key {
            let lookup = (event.provider, key.clone());
            if let Some(&index) = keyed.get(&lookup) {
                let previous: &mut UsageEvent = unique.get_mut(index).expect("known event index");
                if matches!(event.provider, Provider::Claude | Provider::Opencode) {
                    previous.merge_snapshot(&event);
                }
                continue;
            }
            keyed.insert(lookup, unique.len());
        }
        unique.push(event);
    }
    unique
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageTotals {
    pub tokens: Tokens,
    pub requests: u64,
    pub priced_requests: u64,
    pub cost_usd: Option<f64>,
}

impl UsageTotals {
    fn merge(&mut self, part: &Self) {
        self.tokens = self.tokens.add(part.tokens);
        self.requests += part.requests;
        self.priced_requests += part.priced_requests;
        if let Some(cost) = part.cost_usd {
            self.cost_usd = Some(self.cost_usd.unwrap_or_default() + cost);
        }
    }

    fn add(&mut self, event: &UsageEvent, cost: Option<f64>) {
        self.tokens = self.tokens.add(event.tokens);
        self.requests += 1;
        if let Some(cost) = cost {
            self.priced_requests += 1;
            self.cost_usd = Some(self.cost_usd.unwrap_or_default() + cost);
        }
    }
}

#[derive(Debug, Serialize)]
pub struct DailyUsage {
    pub day: String,
    pub provider: Provider,
    pub model: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Serialize)]
pub struct ModelUsage {
    pub provider: Provider,
    pub model: String,
    #[serde(flatten)]
    pub totals: UsageTotals,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReport {
    pub daily: Vec<DailyUsage>,
    pub by_model: Vec<ModelUsage>,
    pub by_provider: BTreeMap<Provider, UsageTotals>,
    pub totals: UsageTotals,
    pub skipped_lines: usize,
    pub unreadable_files: usize,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageQuery {
    pub from_day: Option<String>,
    pub through_day: Option<String>,
    pub providers: Option<Vec<Provider>>,
}

pub fn aggregate_usage(
    events: impl IntoIterator<Item = UsageEvent>,
    query: &UsageQuery,
) -> CoreResult<UsageReport> {
    report_daily(group_usage(events).iter(), query)
}

type DailyTotals = BTreeMap<(Date, Provider, String), UsageTotals>;

fn group_usage(events: impl IntoIterator<Item = UsageEvent>) -> DailyTotals {
    let mut daily = DailyTotals::new();
    // Deduplicate across all transcripts for each provider before bucketing by day.
    for event in deduplicate(events.into_iter().collect()) {
        let model = pricing::model_name(event.provider, &event.model);
        let cost = event
            .recorded_cost_usd
            .or_else(|| pricing::estimate(&event, &model));
        daily
            .entry((event.day, event.provider, model))
            .or_default()
            .add(&event, cost);
    }
    daily
}

fn report_daily<'a>(
    daily: impl Iterator<Item = (&'a (Date, Provider, String), &'a UsageTotals)>,
    query: &UsageQuery,
) -> CoreResult<UsageReport> {
    let dates = |value: Option<&str>| {
        value
            .map(|text| {
                let format = time::format_description::parse_borrowed::<2>("[year]-[month]-[day]")
                    .expect("usage date format");
                Date::parse(text, &format).map_err(|_| {
                    CoreError::invalid_argument("Invalid usage day, expected YYYY-MM-DD")
                })
            })
            .transpose()
    };
    let from = dates(query.from_day.as_deref())?;
    let through = dates(query.through_day.as_deref())?;
    if matches!((from, through), (Some(from), Some(through)) if from > through) {
        return Err(CoreError::invalid_argument("Usage date range is reversed"));
    }
    let mut report = UsageReport::default();
    let mut models = BTreeMap::<_, UsageTotals>::new();
    for ((day, provider, model), totals) in daily {
        if from.is_some_and(|from| *day < from)
            || through.is_some_and(|through| *day > through)
            || query
                .providers
                .as_ref()
                .is_some_and(|providers| !providers.contains(provider))
        {
            continue;
        }
        models
            .entry((*provider, model.clone()))
            .or_default()
            .merge(totals);
        report
            .by_provider
            .entry(*provider)
            .or_default()
            .merge(totals);
        report.totals.merge(totals);
        report.daily.push(DailyUsage {
            day: day.to_string(),
            provider: *provider,
            model: model.clone(),
            totals: totals.clone(),
        });
    }
    // Provider indexes are kept separately, but report order is chronological.
    report
        .daily
        .sort_by(|a, b| (&a.day, a.provider, &a.model).cmp(&(&b.day, b.provider, &b.model)));
    report.by_model = models
        .into_iter()
        .map(|((provider, model), totals)| ModelUsage {
            provider,
            model,
            totals,
        })
        .collect();
    Ok(report)
}

#[derive(Debug, Clone)]
pub struct UsageRoot {
    pub provider: Provider,
    pub path: PathBuf,
}

pub fn usage_roots(home: &Path) -> Vec<UsageRoot> {
    let env_path = |name: &str| {
        std::env::var_os(name)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
    };
    let claude = env_path("CLAUDE_CONFIG_DIR").unwrap_or_else(|| home.join(".claude"));
    let codex = env_path("CODEX_HOME").unwrap_or_else(|| home.join(".codex"));
    let gemini = env_path("GEMINI_CONFIG_DIR").unwrap_or_else(|| home.join(".gemini"));
    let gemini_cli = env_path("GEMINI_CLI_HOME")
        .map(|path| path.join(".gemini"))
        .unwrap_or_else(|| gemini.clone());
    let antigravity =
        env_path("ANTIGRAVITY_HOME").unwrap_or_else(|| gemini.join("antigravity-cli"));
    let opencode = env_path("XDG_DATA_HOME")
        .unwrap_or_else(|| home.join(".local/share"))
        .join("opencode");
    vec![
        UsageRoot {
            provider: Provider::Claude,
            path: claude.join("projects"),
        },
        UsageRoot {
            provider: Provider::Claude,
            path: claude.join("transcripts"),
        },
        UsageRoot {
            provider: Provider::Codex,
            path: codex.join("sessions"),
        },
        UsageRoot {
            provider: Provider::Gemini,
            path: gemini_cli.join("tmp"),
        },
        UsageRoot {
            provider: Provider::Gemini,
            path: antigravity.join("brain"),
        },
        UsageRoot {
            provider: Provider::Gemini,
            path: gemini.join("antigravity/brain"),
        },
        UsageRoot {
            provider: Provider::Opencode,
            path: opencode.join("transcripts"),
        },
    ]
}

#[derive(PartialEq, Eq)]
struct FileStamp {
    size: u64,
    modified: SystemTime,
    #[cfg(unix)]
    file_id: (u64, u64, i64, i64),
    #[cfg(not(unix))]
    created: Option<SystemTime>,
}

impl FileStamp {
    fn read(metadata: Metadata) -> io::Result<Self> {
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        Ok(Self {
            size: metadata.len(),
            modified: metadata.modified()?,
            #[cfg(unix)]
            file_id: (
                metadata.dev(),
                metadata.ino(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            ),
            #[cfg(not(unix))]
            created: metadata.created().ok(),
        })
    }
}

struct CachedFile {
    stamp: FileStamp,
    parsed: ParsedUsage,
}

// Even a coarse or restored directory timestamp must not hide new files forever.
const FULL_SCAN_INTERVAL: Duration = Duration::from_secs(60);

struct ProviderIndex {
    checked: Instant,
    scanned: Option<Instant>,
    directories: Vec<(PathBuf, Option<FileStamp>)>,
    totals: DailyTotals,
    skipped: usize,
    unreadable: usize,
}

fn directories_unchanged(directories: &[(PathBuf, Option<FileStamp>)]) -> bool {
    directories
        .iter()
        .all(|(path, stamp)| match std::fs::metadata(path) {
            Ok(meta) => FileStamp::read(meta).is_ok_and(|current| stamp.as_ref() == Some(&current)),
            Err(err) => stamp.is_none() && err.kind() == io::ErrorKind::NotFound,
        })
}

#[derive(Default)]
struct TranscriptPaths {
    directories: Vec<(PathBuf, Option<FileStamp>)>,
    files: BTreeSet<(Provider, PathBuf)>,
    unreadable: usize,
}

impl TranscriptPaths {
    fn collect(&mut self, root: &UsageRoot) {
        let mut pending = vec![root.path.clone()];
        while let Some(path) = pending.pop() {
            // Stamp before opening the directory. A sorted walker may have
            // already collected all children by the time it yields the parent.
            let metadata = if path == root.path {
                std::fs::metadata(&path)
            } else {
                std::fs::symlink_metadata(&path)
            };
            let metadata = match metadata {
                Ok(meta) => meta,
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    self.directories.push((path, None));
                    continue;
                }
                Err(_) => {
                    self.unreadable += 1;
                    continue;
                }
            };
            let is_dir = metadata.is_dir();
            if !is_dir {
                if path != root.path {
                    continue;
                }
                if metadata.is_file() && usage_file(root.provider, &path) {
                    self.files.insert((root.provider, path.clone()));
                }
            }
            match FileStamp::read(metadata) {
                Ok(stamp) => self.directories.push((path.clone(), Some(stamp))),
                Err(_) => self.unreadable += 1,
            }
            if !is_dir {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(path) else {
                self.unreadable += 1;
                continue;
            };
            for entry in entries {
                match entry.and_then(|e| e.file_type().map(|kind| (kind, e.path()))) {
                    Ok((kind, path)) if kind.is_dir() => pending.push(path),
                    Ok((kind, path)) if kind.is_file() && usage_file(root.provider, &path) => {
                        self.files.insert((root.provider, path));
                    }
                    Ok(_) => (),
                    Err(_) => self.unreadable += 1,
                }
            }
        }
    }
}

#[derive(Default)]
pub struct UsageStats {
    roots: Vec<UsageRoot>,
    cache: BTreeMap<(Provider, PathBuf), CachedFile>,
    indexes: BTreeMap<Provider, ProviderIndex>,
}

impl UsageStats {
    pub fn new(roots: Vec<UsageRoot>) -> Self {
        Self {
            roots,
            ..Self::default()
        }
    }

    /// Direct callers require read-after-write consistency, including same-size rewrites.
    pub fn report(&mut self, query: &UsageQuery) -> CoreResult<UsageReport> {
        self.report_with_age(query, Duration::ZERO)
    }

    /// Burst queries from the panel/mobile UI can change filters without touching disk.
    pub(crate) fn report_cached(&mut self, query: &UsageQuery) -> CoreResult<UsageReport> {
        self.report_with_age(query, Duration::from_secs(2))
    }

    fn report_with_age(&mut self, query: &UsageQuery, age: Duration) -> CoreResult<UsageReport> {
        let providers: BTreeSet<_> = self
            .roots
            .iter()
            .map(|root| root.provider)
            .filter(|p| {
                query
                    .providers
                    .as_ref()
                    .is_none_or(|wanted| wanted.contains(p))
            })
            .collect();
        for &provider in &providers {
            if let Some(index) = self.indexes.get_mut(&provider)
                && index.unreadable == 0
                && index
                    .scanned
                    .is_some_and(|t| t.elapsed() < FULL_SCAN_INTERVAL)
            {
                if index.checked.elapsed() < age {
                    continue;
                }
                // Directory stamps catch creates, moves, and deletes. File stamps
                // catch appends and in-place rewrites without reopening every file.
                let unchanged = directories_unchanged(&index.directories)
                    && self.cache.iter().all(|((p, path), file)| {
                        *p != provider
                            || std::fs::symlink_metadata(path)
                                .and_then(FileStamp::read)
                                .is_ok_and(|stamp| stamp == file.stamp)
                    });
                if unchanged {
                    index.checked = Instant::now();
                    continue;
                }
            }
            let mut index = self.scan(provider);
            // Retry once for a racing create, but never spin on a busy tree.
            // An unstable second pass serves this call only.
            if index.scanned.is_none() {
                index = self.scan(provider);
            }
            self.indexes.insert(provider, index);
        }
        let indexes = providers.iter().map(|p| &self.indexes[p]);
        let mut report =
            report_daily(indexes.clone().flat_map(|index| index.totals.iter()), query)?;
        for index in indexes {
            report.skipped_lines += index.skipped;
            report.unreadable_files += index.unreadable;
        }
        Ok(report)
    }

    fn scan(&mut self, provider: Provider) -> ProviderIndex {
        let mut paths = TranscriptPaths::default();
        for root in self.roots.iter().filter(|root| root.provider == provider) {
            paths.collect(root);
        }
        self.summarize(provider, paths)
    }

    fn summarize(&mut self, provider: Provider, paths: TranscriptPaths) -> ProviderIndex {
        let mut unreadable = paths.unreadable;
        let mut skipped = 0;
        let mut events = Vec::new();
        for key in &paths.files {
            match self.file(key) {
                Ok(parsed) => {
                    skipped += parsed.skipped_lines;
                    events.extend(parsed.events.iter().cloned());
                }
                Err(_) => unreadable += 1,
            }
        }
        let scanned = directories_unchanged(&paths.directories).then(Instant::now);
        if unreadable == 0 && scanned.is_some() {
            self.cache
                .retain(|key, _| key.0 != provider || paths.files.contains(key));
        }
        ProviderIndex {
            checked: Instant::now(),
            scanned,
            directories: paths.directories,
            totals: group_usage(events),
            skipped,
            unreadable,
        }
    }

    fn file(&mut self, key: &(Provider, PathBuf)) -> io::Result<&ParsedUsage> {
        let file = File::open(&key.1)?;
        let stamp = FileStamp::read(file.metadata()?)?;
        if self.cache.get(key).is_none_or(|entry| entry.stamp != stamp) {
            let parsed = if key.0 == Provider::Gemini
                && key.1.extension().is_some_and(|ext| ext == "json")
            {
                if stamp.size > 16 * 1024 * 1024 {
                    return Err(io::Error::other("Gemini transcript exceeds size limit"));
                }
                let value: Value = serde_json::from_reader(BufReader::new(&file))?;
                let mut context = Context::default();
                gemini_context(&value, &mut context);
                let events = value["messages"]
                    .as_array()
                    .ok_or_else(|| io::Error::other("Invalid Gemini transcript"))?
                    .iter()
                    .filter_map(|item| gemini_event(item, &mut context))
                    .collect();
                ParsedUsage {
                    events,
                    skipped_lines: 0,
                }
            } else {
                parse_usage(
                    key.0,
                    BufReader::new(&file),
                    key.1
                        .file_stem()
                        .and_then(|name| name.to_str())
                        .unwrap_or(""),
                )?
            };
            let current = FileStamp::read(std::fs::metadata(&key.1)?)?;
            if stamp != current {
                return Err(io::Error::other("Usage file changed during scanning"));
            }
            self.cache.insert(key.clone(), CachedFile { stamp, parsed });
        }
        Ok(&self.cache.get(key).expect("cached usage file").parsed)
    }
}

fn usage_file(provider: Provider, path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "jsonl")
        || (provider == Provider::Gemini
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("session-") && name.ends_with(".json")))
}

pub(crate) fn report_task_error() -> CoreError {
    CoreError::new(ErrorCode::Internal, "Usage stats task failed")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn racing_create_invalidates_scan_and_full_rescan_bounds_coarse_timestamps() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("nested");
        std::fs::create_dir(&nested).unwrap();
        let root = UsageRoot {
            provider: Provider::Claude,
            path: dir.path().into(),
        };
        let mut stats = UsageStats::new(vec![root.clone()]);
        let mut paths = TranscriptPaths::default();
        paths.collect(&root);
        // Insert after enumeration and before publishing the index.
        let record = r#"{"type":"assistant","timestamp":"2026-10-01T00:00:00Z","message":{"model":"test","usage":{"input_tokens":12}}}"#;
        std::fs::write(nested.join("late.jsonl"), record).unwrap();
        let stale = stats.summarize(root.provider, paths);
        assert!(stale.scanned.is_none());
        stats.indexes.insert(root.provider, stale);
        let query = UsageQuery::default();
        assert_eq!(stats.report_cached(&query).unwrap().totals.tokens.input, 12);

        // Simulate a second directory change with an indistinguishable stamp.
        std::fs::write(nested.join("another.jsonl"), record.replace("12", "7")).unwrap();
        let cached = stats.indexes.get_mut(&root.provider).unwrap();
        for (path, stamp) in &mut cached.directories {
            *stamp = Some(FileStamp::read(std::fs::metadata(path).unwrap()).unwrap());
        }
        cached.scanned = Some(Instant::now() - FULL_SCAN_INTERVAL);
        assert_eq!(stats.report_cached(&query).unwrap().totals.tokens.input, 19);
    }

    #[test]
    fn reports_reuse_provider_totals_across_filters_and_revalidate_nested_paths() {
        let dir = tempfile::tempdir().unwrap();
        let subdir = dir.path().join("nested");
        let root = UsageRoot {
            provider: Provider::Claude,
            path: dir.path().into(),
        };
        let mut stats = UsageStats::new(vec![root]);
        let all = UsageQuery::default();
        let day = UsageQuery {
            from_day: Some("2026-10-01".into()),
            providers: Some(vec![Provider::Claude]),
            ..Default::default()
        };
        let record = |day, tokens| {
            format!(
                r#"{{"type":"assistant","timestamp":"{day}T00:00:00Z","message":{{"model":"test","usage":{{"input_tokens":{tokens}}}}}}}"#
            )
        };
        std::fs::create_dir(&subdir).unwrap();
        let path = subdir.join("usage.jsonl");
        std::fs::write(
            &path,
            format!("{}\n{}", record("2026-09-30", 10), record("2026-10-01", 12)),
        )
        .unwrap();
        assert_eq!(stats.report_cached(&all).unwrap().totals.tokens.input, 22);
        std::fs::remove_file(&path).unwrap();
        assert_eq!(stats.report_cached(&day).unwrap().totals.tokens.input, 12);
        stats.indexes.get_mut(&Provider::Claude).unwrap().checked -= Duration::from_secs(3);
        assert_eq!(stats.report_cached(&all).unwrap().totals.requests, 0);
        std::fs::write(&path, record("2026-10-02", 18)).unwrap();
        assert_eq!(stats.report(&day).unwrap().totals.tokens.input, 18);
    }
}
