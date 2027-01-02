use crate::emulation::{FeedEvents, LiveEvent};
use serde_json::{Value, json};
use std::collections::VecDeque;

#[derive(Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct ProgramStatus {
    records: VecDeque<Value>,
    pub snapshot: Option<Value>,
    active: bool,
    seq: u64,
    working_since: Option<u64>,
}

impl ProgramStatus {
    pub fn process(&mut self, events: &FeedEvents, now: u64, hook_seq: u64) -> bool {
        let before = self.snapshot.clone();
        for event in &events.live {
            let root_report = match event {
                LiveEvent::Reset | LiveEvent::Mark('C') => {
                    self.records.clear();
                    self.active = false;
                    self.working_since = None;
                    false
                }
                LiveEvent::Mark('A') => {
                    self.records.retain(|record| {
                        matches!(record["state"].as_str(), Some("done" | "error"))
                    });
                    self.active = false;
                    self.working_since = None;
                    false
                }
                LiveEvent::Report(index) => {
                    let report = &events.program_status[*index];
                    let id = report["id"].as_str();
                    let clear = report["state"] == "clear";
                    if id.is_none() {
                        self.active = !clear;
                    }
                    self.records.retain(|item| {
                        if clear && id.is_none() {
                            return false;
                        }
                        if item["id"].as_str() == id {
                            return false;
                        }
                        !clear
                            || !id.zip(item["id"].as_str()).is_some_and(|(parent, child)| {
                                child
                                    .strip_prefix(parent)
                                    .is_some_and(|suffix| suffix.starts_with('/'))
                            })
                    });
                    if !clear {
                        if self.records.len() == 256 {
                            self.records.pop_front();
                        }
                        self.records.push_back(report.clone());
                    }
                    id.is_none()
                }
                LiveEvent::Mark(_) => continue,
            };
            self.project(now, hook_seq, root_report);
        }
        [
            "state", "kind", "message", "app", "active", "seq", "hookSeq", "children",
        ]
        .iter()
        .any(|key| {
            before.as_ref().and_then(|value| value.get(*key))
                != self.snapshot.as_ref().and_then(|value| value.get(*key))
        })
    }

    fn project(&mut self, now: u64, hook_seq: u64, root_report: bool) {
        let Some(root) = self.records.iter().find(|record| record["id"].is_null()) else {
            self.snapshot = None;
            self.working_since = None;
            return;
        };
        let previous = self.snapshot.as_ref().unwrap_or(&Value::Null);
        let app = root["app"].as_str().map(|name| match name {
            "claude-code" => "claude",
            "grok-build" => "grok",
            "kimi-code" => "kimi",
            "kiro-cli" => "kiro",
            name => name,
        });
        let transition = previous.is_null()
            || root["state"] != previous["state"]
            || root["kind"] != previous["kind"]
            || app != previous["app"].as_str()
            || (self.active && previous["active"] != true);
        if transition {
            self.seq += 1;
            if root["state"] == "working" && self.active {
                self.working_since = Some(now);
            }
        }
        let mut next = json!({
            "state": root["state"], "active": self.active, "seq": self.seq,
            "stateSince": if transition { now } else { previous["stateSince"].as_u64().unwrap_or(now) },
            "observedAt": if root_report { now } else { previous["observedAt"].as_u64().unwrap_or(now) },
        });
        for key in ["kind", "progress"] {
            if let Some(value) = root.get(key) {
                next[key] = value.clone();
            }
        }
        if let Some(app) = app {
            next["app"] = json!(app);
        }
        if let Some(since) = self.working_since {
            next["workingSince"] = json!(since);
        }
        if root_report {
            next["hookSeq"] = json!(hook_seq);
        } else if let Some(seq) = previous.get("hookSeq") {
            next["hookSeq"] = seq.clone();
        }
        if let Some(message) = root["msg"].as_str().and_then(display_text) {
            next["message"] = json!(message);
        }
        let children: Vec<_> = self
            .records
            .iter()
            .filter(|record| !record["id"].is_null())
            .map(|record| {
                let mut inherited = record.clone();
                if inherited.get("app").is_none() {
                    let mut id = record["id"].as_str().unwrap_or("");
                    while !id.is_empty() {
                        id = id.rsplit_once('/').map_or("", |(parent, _)| parent);
                        let owner = self
                            .records
                            .iter()
                            .find(|item| item["id"].as_str().unwrap_or("") == id);
                        if let Some(app) = owner.and_then(|item| item.get("app")) {
                            inherited["app"] = app.clone();
                            break;
                        }
                    }
                }
                inherited
            })
            .collect();
        if !children.is_empty() {
            next["children"] = json!(children);
        }
        self.snapshot = Some(next);
    }
}

fn display_text(text: &str) -> Option<String> {
    let display: String = text
        .chars()
        .filter(|c| {
            !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2069}' | '\u{feff}')
        })
        .collect();
    let display = display.trim();
    if display.is_empty() {
        return None;
    }
    if display.encode_utf16().count() <= 400 {
        return Some(display.to_owned());
    }
    let mut units = 0;
    let mut result: String = display
        .chars()
        .take_while(|c| {
            units += c.len_utf16();
            units < 400
        })
        .collect();
    result.push('…');
    Some(result)
}
