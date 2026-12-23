use std::sync::LazyLock;

use regex::Regex;

use super::{Provider, UsageEvent};

type Rates = [f64; 5]; // New input, cache read, output, 5-minute write, 1-hour write.

#[derive(Clone, Copy)]
struct Price {
    standard: Rates,
    long: Option<(u64, Rates)>,
}

impl Price {
    const fn standard(standard: Rates) -> Self {
        Self {
            standard,
            long: None,
        }
    }

    const fn with_long(self, threshold: u64, rates: Rates) -> Self {
        Self {
            long: Some((threshold, rates)),
            ..self
        }
    }
}

const fn prompt(input: f64, cache: f64, output: f64) -> Rates {
    [input, cache, output, 0.0, 0.0]
}

const fn claude(input: f64, cache: f64, output: f64) -> Rates {
    [input, cache, output, input * 1.25, input * 2.0]
}

// Keep the repository's versioned pricing policy in USD per million tokens.
fn claude_price(model: &str) -> Option<Price> {
    let base = match model {
        "claude-fable-5-2" | "claude-mythos-5-2" => claude(8.0, 0.2, 40.0),
        "claude-fable-5-1" | "claude-mythos-5-1" => claude(10.0, 0.25, 50.0),
        "claude-fable-5" | "claude-mythos-5" => claude(10.0, 1.0, 50.0),
        "claude-opus-5-5" => claude(4.0, 0.2, 20.0),
        "claude-opus-5" | "claude-opus-4-8" | "claude-opus-4-7" | "claude-opus-4-6"
        | "claude-opus-4-5" => claude(5.0, 0.5, 25.0),
        "claude-opus-4-1" | "claude-opus-4" => claude(15.0, 1.5, 75.0),
        "claude-sonnet-5-5" => claude(2.0, 0.1, 10.0),
        "claude-sonnet-5" => claude(2.0, 0.2, 10.0),
        "claude-sonnet-4-5" | "claude-sonnet-4" => {
            return Some(
                Price::standard(claude(3.0, 0.3, 15.0)).with_long(200_000, claude(6.0, 0.6, 22.5)),
            );
        }
        "claude-sonnet-4-6" | "claude-sonnet-3-7" | "claude-sonnet-3-5" => claude(3.0, 0.3, 15.0),
        "claude-haiku-5-5" => {
            return Some(
                Price::standard(claude(0.1, 0.01, 0.5)).with_long(100_000, claude(0.5, 0.05, 2.5)),
            );
        }
        "claude-haiku-4-5" => claude(1.0, 0.1, 5.0),
        "claude-haiku-3-5" => claude(0.8, 0.08, 4.0),
        "claude-haiku-3" => [0.25, 0.03, 1.25, 0.3, 0.5],
        _ => return None,
    };
    Some(Price::standard(base))
}

fn codex_price(model: &str) -> Option<Price> {
    let rates = match model {
        "gpt-5" | "gpt-5.1" | "gpt-5.1-codex" | "gpt-5.1-codex-max" => prompt(1.25, 0.125, 10.0),
        "gpt-5.2" | "gpt-5.2-codex" | "gpt-5.3" | "gpt-5.3-codex" | "gpt-5.3-codex-spark" => {
            prompt(1.75, 0.175, 14.0)
        }
        "gpt-5.2-pro" => prompt(21.0, 21.0, 168.0),
        "gpt-5.4-mini" => prompt(0.75, 0.075, 4.5),
        "gpt-5.4-nano" => prompt(0.2, 0.02, 1.25),
        _ => {
            let (input, cached, output, long_output) = match model {
                "gpt-5.4-pro" | "gpt-5.5-pro" => (30.0, 30.0, 180.0, 270.0),
                "gpt-5.4" => (2.5, 0.25, 15.0, 22.5),
                "gpt-5.5" => (5.0, 0.5, 30.0, 45.0),
                "gpt-5.6-sol" => (4.0, 0.4, 20.0, 30.0),
                "gpt-5.6-terra" => (2.0, 0.2, 12.0, 18.0),
                "gpt-5.6-luna" => (0.2, 0.02, 1.2, 1.8),
                "gpt-6-astra" => (10.0, 1.0, 50.0, 75.0),
                "gpt-6-sol" => (2.0, 0.2, 10.0, 15.0),
                "gpt-6.1-sol" | "gpt-6.2-sol" => (2.0, 0.1, 10.0, 15.0),
                "gpt-6-luna" => (0.1, 0.01, 0.5, 0.75),
                _ => return None,
            };
            return Some(
                Price::standard(prompt(input, cached, output))
                    .with_long(272_000, prompt(input * 2.0, cached * 2.0, long_output)),
            );
        }
    };
    Some(Price::standard(rates))
}

fn gemini_price(model: &str) -> Option<Price> {
    let rates = match model {
        "gemini-2.5-pro" => {
            return Some(
                Price::standard(prompt(1.25, 0.125, 10.0))
                    .with_long(200_000, prompt(2.5, 0.25, 15.0)),
            );
        }
        "gemini-3-pro" | "gemini-3.1-pro" => {
            return Some(
                Price::standard(prompt(2.0, 0.2, 12.0)).with_long(200_000, prompt(4.0, 0.4, 18.0)),
            );
        }
        "gemini-2.5-flash" => prompt(0.3, 0.03, 2.5),
        "gemini-2.5-flash-lite" => prompt(0.1, 0.01, 0.4),
        "gemini-2.0-flash" => prompt(0.1, 0.025, 0.4),
        "gemini-2.0-flash-lite" => prompt(0.075, 0.01875, 0.3),
        "gemini-3-flash" => prompt(0.5, 0.05, 3.0),
        "gemini-4-neon" => prompt(3.0, 0.15, 15.0),
        "gemini-4-hydrogen" => prompt(1.5, 0.075, 7.5),
        _ => return None,
    };
    Some(Price::standard(rates))
}

static CLAUDE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?:^|[^a-z])(?P<family>fable|mythos|opus|sonnet|haiku)-(?P<major>[0-9]{1,2})(?:-(?P<minor>[0-9]{1,2})\b)?\b"
).expect("Claude model regex")
});
static LEGACY_CLAUDE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"\b(?P<major>[0-9]{1,2})(?:-(?P<minor>[0-9]{1,2}))?-(?P<family>fable|mythos|opus|sonnet|haiku)\b"
).expect("legacy Claude model regex")
});
static GEMINI: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^(gemini-(?:4-(?:neon|hydrogen)|2\.[05]-flash(?:-lite)?|2\.5-pro|3(?:\.1)?-pro|3-flash))(?:-(?:tiered|minimal|low|medium|high|xhigh|preview|exp|latest|00[0-9]|[0-9]{2}-[0-9]{2}|[0-9]{2}-[0-9]{4}|[0-9]{4}-[0-9]{2}-[0-9]{2}))*$"
).expect("Gemini model regex")
});
static REASONING: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?:[- ](?:minimal|low|medium|high|xhigh|auto|none)|\s*\((?:minimal|low|medium|high|xhigh|auto|none|max|ultra)\))$"
).expect("reasoning tier regex")
});

const CODEX_PREFIXES: &[&str] = &[
    "gpt-5.1-codex-max",
    "gpt-5.1-codex",
    "gpt-5.1",
    "gpt-5.2-pro",
    "gpt-5.2-codex",
    "gpt-5.2",
    "gpt-5.3-codex-spark",
    "gpt-5.3-codex",
    "gpt-5.3",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.4-pro",
    "gpt-5.4",
    "gpt-5.5-pro",
    "gpt-5.5",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-6-astra",
    "gpt-6-sol",
    "gpt-6.1-sol",
    "gpt-6.2-sol",
    "gpt-6-luna",
];

pub(super) fn model_name(provider: Provider, raw: &str) -> String {
    if raw.is_empty() {
        return "unknown".into();
    }
    if provider == Provider::Opencode {
        return raw.into();
    }
    let model = raw.trim().to_ascii_lowercase();
    match provider {
        Provider::Claude => {
            if model == "model_placeholder_m26" {
                return "claude-opus-4-6".into();
            }
            if model == "model_placeholder_m35" {
                return "claude-sonnet-4-6".into();
            }
            let normalized = model.replace('.', "-");
            if let Some(parts) = CLAUDE
                .captures(&normalized)
                .or_else(|| LEGACY_CLAUDE.captures(&normalized))
            {
                let mut key = format!("claude-{}-{}", &parts["family"], &parts["major"]);
                if let Some(minor) = parts.name("minor") {
                    key.push('-');
                    key.push_str(minor.as_str());
                }
                if claude_price(&key).is_some() {
                    return key;
                }
            }
        }
        Provider::Codex => {
            let mut normalized: &str = &model;
            for _ in 0..4 {
                let Some(suffix) = REASONING.find(normalized) else {
                    break;
                };
                normalized = &normalized[..suffix.start()];
            }
            if normalized == "gpt-5-codex" {
                return "gpt-5".into();
            }
            if normalized == "gpt-5.6" {
                return "gpt-5.6-sol".into();
            }
            if let Some(prefix) = CODEX_PREFIXES.iter().find(|&&key| {
                normalized == key
                    || normalized
                        .strip_prefix(key)
                        .is_some_and(|tail| tail.starts_with('-'))
            }) {
                return (*prefix).into();
            }
        }
        Provider::Gemini => {
            if let Some(parts) = GEMINI.captures(&model) {
                return parts[1].into();
            }
        }
        Provider::Opencode => {}
    }
    model
}

pub(super) fn estimate(event: &UsageEvent, model: &str) -> Option<f64> {
    let price = match event.provider {
        Provider::Claude => claude_price(model),
        Provider::Codex => codex_price(model),
        Provider::Gemini => gemini_price(model),
        Provider::Opencode => None,
    }?;
    let tokens = event.tokens;
    let rates = price
        .long
        .filter(|(threshold, _)| event.request_context_known && tokens.input > *threshold)
        .map_or(price.standard, |(_, rate)| rate);
    let counts = [
        tokens.input - tokens.cache_read - tokens.cache_write,
        tokens.cache_read,
        tokens.output,
        tokens.cache_write - tokens.cache_write_1h,
        tokens.cache_write_1h,
    ];
    Some(
        counts
            .into_iter()
            .zip(rates)
            .map(|(count, rate)| count as f64 * rate)
            .sum::<f64>()
            / 1_000_000.0,
    )
}
