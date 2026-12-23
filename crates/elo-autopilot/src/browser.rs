use std::collections::{BTreeMap, HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use elo_protocol::traits::ShellServicesApi;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::config::Language;
use crate::process::{Cancellation, cancelled_error};

const MAX_CAPTURES: usize = 50;
pub const DEFAULT_BROWSER_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BrowserAction {
    Open,
    Inspect,
    Screenshot,
    Close,
}

impl BrowserAction {
    fn as_str(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Inspect => "inspect",
            Self::Screenshot => "screenshot",
            Self::Close => "close",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesignCapture {
    pub url: String,
    pub selector: String,
    pub tag_name: String,
    pub text_snippet: String,
    pub outer_html: String,
    pub computed_styles: BTreeMap<String, String>,
    pub bounding_box: Bounds,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_data_url: Option<String>,
    pub captured_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Default)]
struct BrowserSession {
    url: Option<String>,
    captures: VecDeque<DesignCapture>,
}

#[derive(Clone)]
pub struct BrowserBridge {
    shell: Arc<dyn ShellServicesApi>,
    sessions: Arc<Mutex<HashMap<String, BrowserSession>>>,
    timeout: Duration,
}

impl BrowserBridge {
    pub fn new(shell: Arc<dyn ShellServicesApi>) -> Self {
        Self {
            shell,
            sessions: Arc::default(),
            timeout: DEFAULT_BROWSER_TIMEOUT,
        }
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub fn url(&self, run_id: &str) -> Option<String> {
        self.sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(run_id)?
            .url
            .clone()
    }

    pub fn captures(&self, run_id: &str) -> Vec<DesignCapture> {
        self.sessions
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(run_id)
            .map(|session| session.captures.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn request(
        &self,
        run_id: &str,
        action: BrowserAction,
        url: Option<&str>,
        cancellation: &Cancellation,
    ) -> CoreResult<Value> {
        cancellation.check()?;
        let url = url.map(str::trim).filter(|url| !url.is_empty());
        if action == BrowserAction::Open {
            validate_url(url.ok_or_else(|| {
                CoreError::invalid_argument("Field \"url\" is required when action is \"open\".")
            })?)?;
        }
        let mut params = json!({"runId":run_id,"requestId":Uuid::new_v4()});
        if let Some(url) = url {
            params["url"] = json!(url);
        }
        let timeout = self.timeout.as_millis().clamp(1, u32::MAX as u128) as u32;
        let response = tokio::select! {
            biased;
            () = cancellation.cancelled() => return Err(cancelled_error()),
            result = tokio::time::timeout(
                Duration::from_millis(u64::from(timeout)),
                self.shell.request_ui_browser_action(action.as_str(), params, timeout)
            ) => result.map_err(|_| CoreError::new(ErrorCode::Timeout, format!("Browser {} timed out after {timeout}ms", action.as_str())))??,
        };
        let result = match response["ok"].as_bool() {
            Some(false) => {
                return Err(CoreError::new(
                    ErrorCode::Unavailable,
                    response["error"]
                        .as_str()
                        .unwrap_or("Browser action failed"),
                ));
            }
            Some(true)
                if response.as_object().is_some_and(|object| {
                    object
                        .keys()
                        .all(|key| matches!(key.as_str(), "ok" | "result"))
                }) =>
            {
                response["result"].clone()
            }
            _ => response,
        };
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if action == BrowserAction::Close {
            sessions.remove(run_id);
        } else {
            let session = sessions.entry(run_id.into()).or_default();
            let resolved_url = result["url"]
                .as_str()
                .or(url)
                .filter(|value| !value.is_empty());
            if let Some(url) = resolved_url {
                session.url = Some(url.into());
            }
            let capture = result.get("capture").unwrap_or(&result);
            if action == BrowserAction::Inspect
                && let Ok(capture) = serde_json::from_value::<DesignCapture>(capture.clone())
            {
                if session.captures.len() == MAX_CAPTURES {
                    session.captures.pop_front();
                }
                session.url = Some(capture.url.clone());
                session.captures.push_back(capture);
            }
        }
        Ok(result)
    }
}

pub fn design_follow_up(capture: &DesignCapture, note: &str, language: Language) -> String {
    let title = language.text(
        "Embedded Browser Design Mode Capture",
        "嵌入式浏览器设计模式捕获",
    );
    let mut prompt = format!(
        "### {title}\nURL: {}\n{}: {} <{}>\n{}: {:.0}, {:.0}, {:.0} × {:.0}\n{}: {}\n",
        capture.url,
        language.text("Selector", "选择器"),
        capture.selector,
        capture.tag_name,
        language.text("Bounding box", "边界框"),
        capture.bounding_box.x,
        capture.bounding_box.y,
        capture.bounding_box.width,
        capture.bounding_box.height,
        language.text("Captured at", "捕获时间"),
        capture.captured_at,
    );
    if !capture.text_snippet.trim().is_empty() {
        prompt.push_str(&format!(
            "\n{}: {}\n",
            language.text("Visible text", "可见文本"),
            capture.text_snippet.chars().take(400).collect::<String>()
        ));
    }
    if !capture.computed_styles.is_empty() {
        prompt.push_str("\nCSS\n");
        for (property, value) in capture.computed_styles.iter().take(128) {
            prompt.push_str(&format!("{property}: {value};\n"));
        }
    }
    if !capture.outer_html.is_empty() {
        prompt.push_str("\nDOM\n");
        prompt.extend(capture.outer_html.chars().take(4_000));
        prompt.push('\n');
    }
    let note = note.trim();
    if note.is_empty() {
        prompt.push_str(language.text(
            "\nReview the captured element and make any adjustments needed to meet the design goal.",
            "\n请检查捕获的元素，并进行符合设计目标所需的调整。",
        ));
    } else {
        prompt.push_str(&format!(
            "\n{}: {note}",
            language.text("User note", "用户备注")
        ));
    }
    prompt
}

pub(crate) fn validate_url(url: &str) -> CoreResult<()> {
    // Only hand HTTP(S) navigations to the shell. Its browser still owns URL
    // normalization and navigation policy.
    let (scheme, rest) = url.split_once("://").unwrap_or_default();
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let parsed = authority.parse::<axum::http::uri::Authority>();
    if (!scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https"))
        || authority.contains(['@', '\\'])
        || url.chars().any(|c| c.is_whitespace() || c.is_control())
        || !parsed.is_ok_and(|authority| {
            !authority.host().is_empty() && !authority.port().is_some_and(|port| port.as_u16() == 0)
        })
    {
        return Err(CoreError::invalid_argument(
            "Field \"url\" must be a valid http(s) URL.",
        ));
    }
    Ok(())
}
