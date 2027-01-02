use crate::endpoint::files::{atomic, ensure_dir, ensure_moshi_dir, random_hex, read_private};
use crate::history::owner::{Claimant, RestoreClaim};
use crate::protocol::{named_id, now_ms, private_askpass_env};
use crate::session::process;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};

const PRIVATE_ENV: &str = "MOSHI_AGENT_ENV_";
const MAX_RECORD_BYTES: usize = 64 * 1024;

#[derive(Clone, Deserialize, Serialize)]
pub struct Recipe {
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command: Option<Vec<String>>,
    args: Vec<String>,
    #[serde(default, deserialize_with = "recipe_env")]
    env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    unset: Vec<String>,
}

fn recipe_env<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    let mut env = BTreeMap::<String, String>::deserialize(deserializer)?;
    env.retain(|name, _| !private_askpass_env(name));
    Ok(env)
}

#[derive(Clone, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct Conversation {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    transcript_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    version: u8,
    agent: String,
    pub pid: u32,
    pub running: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session: Option<Conversation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    launch: Option<Recipe>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    unmatched_launch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    claim: Option<Claimant>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    launched_at: Option<u64>,
    #[serde(default)]
    updated_at: u64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Noted {
    recipe: Recipe,
    id: String,
}

#[derive(Serialize, Deserialize)]
pub struct Resume {
    pub status: Value,
    pub started: u64,
    #[serde(skip)]
    pub work: Option<ResumeWork>,
    typed: bool,
}

pub struct ResumeWork {
    pub claim: RestoreClaim,
    pub command: String,
}

fn resumable(agent: &str) -> bool {
    matches!(agent, "claude" | "codex" | "antigravity")
}

fn env_name(name: &str) -> bool {
    (1..=128).contains(&name.len())
        && !name.as_bytes()[0].is_ascii_digit()
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn valid_word(word: &str) -> bool {
    word.encode_utf16().count() <= 4096 && !word.chars().any(char::is_control)
}

impl Recipe {
    pub fn from_wire(value: &Value) -> Option<Self> {
        let recipe: Self = serde_json::from_value(value.clone()).ok()?;
        if ["command", "env", "unset"]
            .iter()
            .any(|key| value.get(*key).is_some_and(Value::is_null))
            || !recipe.valid()
        {
            return None;
        }
        Some(recipe)
    }

    fn valid(&self) -> bool {
        resumable(&self.agent)
            && self.args.len() <= 64
            && self.args.iter().all(|word| valid_word(word))
            && self
                .env
                .iter()
                .all(|(key, word)| env_name(key) && valid_word(word))
            && self.unset.len() <= 64
            && self.unset.iter().all(|key| env_name(key))
            && self.command.as_ref().is_none_or(|words| {
                !words.is_empty()
                    && words.len() <= 64
                    && words.iter().all(|word| valid_word(word))
                    && !words[0].is_empty()
                    && !words[0].starts_with('-')
                    && !words[0].contains('=')
            })
    }
}

pub fn launch_id(id: &str) -> bool {
    id.len() == 16
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

impl Noted {
    pub fn new(recipe: Recipe, id: String) -> Self {
        Self { recipe, id }
    }
}

pub(crate) fn session_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn strict_path(path: &str) -> bool {
    path.starts_with('/')
        && valid_word(path)
        && (path == "/" || path[1..].split('/').all(|s| !matches!(s, "" | "." | "..")))
}

fn effort(level: &str) -> bool {
    matches!(level, "low" | "medium" | "high" | "xhigh" | "max")
}

pub fn facts_from_payload(payload: &Value) -> Value {
    let mut facts = json!({});
    if let Some(id) = ["session_id", "conversationId"]
        .into_iter()
        .find_map(|key| payload[key].as_str().filter(|id| session_id(id)))
    {
        facts["sessionId"] = json!(id);
    }
    // Codex explicitly marks a hidden thread with a null transcript.
    if payload.get("transcript_path").is_some_and(Value::is_null) {
        facts["transcriptPath"] = Value::Null;
    } else if let Some(path) = ["transcript_path", "transcriptPath"]
        .into_iter()
        .find_map(|key| payload[key].as_str().filter(|path| strict_path(path)))
    {
        facts["transcriptPath"] = json!(path);
    }
    for wire in ["cwd", "source", "reason", "effort"] {
        let Some(value) = payload.get(wire) else {
            continue;
        };
        let value = if wire == "effort" && value.is_object() {
            &value["level"]
        } else {
            value
        };
        let valid = value.as_str().is_some_and(|part| match wire {
            "cwd" => strict_path(part),
            "effort" => effort(part),
            _ => {
                (1..=64).contains(&part.len())
                    && part.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
            }
        });
        if valid {
            facts[wire] = value.clone();
        }
    }
    if super::hook::is_subagent_payload(payload) {
        facts["subagent"] = json!(true);
    }
    facts
}

fn conversation(agent: &str, facts: &Value) -> Option<Conversation> {
    let id = facts["sessionId"].as_str().filter(|id| session_id(id))?;
    let transcript_path = facts["transcriptPath"]
        .as_str()
        .filter(|path| strict_path(path))
        .map(str::to_owned);
    if facts["subagent"] == true || agent == "codex" && transcript_path.is_none() {
        return None;
    }
    Some(Conversation {
        id: id.to_owned(),
        transcript_path,
        cwd: facts["cwd"]
            .as_str()
            .filter(|path| strict_path(path))
            .map(str::to_owned),
        effort: (agent == "claude")
            .then(|| {
                facts["effort"]
                    .as_str()
                    .filter(|level| effort(level))
                    .map(str::to_owned)
            })
            .flatten(),
    })
}

pub fn state_path(home: &Path, id: &str, suffix: &str) -> Option<PathBuf> {
    named_id(id, false).then(|| {
        home.join(".moshi/state")
            .join(format!("moshi-{id}.{suffix}.json"))
    })
}

pub fn state_dir(home: &Path) -> io::Result<()> {
    ensure_moshi_dir(home)?;
    ensure_dir(&home.join(".moshi/state"), false, 0o022)
}

pub fn cleanup(home: &Path, id: &str) {
    if state_dir(home).is_err() {
        return;
    }
    for kind in ["stop", "permission", "start", "transcript", "resume"] {
        if let Some(path) = state_path(home, id, kind) {
            let _ = std::fs::remove_file(path);
        }
    }
}

impl Record {
    pub fn read(home: &Path, id: &str) -> Option<Self> {
        state_dir(home).ok()?;
        let path = state_path(home, id, "resume")?;
        let raw: Value =
            serde_json::from_slice(&read_private(&path, MAX_RECORD_BYTES).ok()?).ok()?;
        let mut record: Self = serde_json::from_value(raw.clone()).ok()?;
        if record.version != 2
            || !resumable(&record.agent)
            || record.unmatched_launch && (record.session.is_some() || record.launch.is_some())
            || raw.get("claim").is_some_and(Value::is_null)
            || raw
                .get("launch")
                .is_some_and(|launch| Recipe::from_wire(launch).is_none())
            || raw.get("session").is_some_and(Value::is_null)
            || record.claim.as_ref().is_some_and(|claim| !claim.valid())
            || record
                .launch
                .as_ref()
                .is_some_and(|recipe| recipe.agent != record.agent)
        {
            return None;
        }
        if let Some(session) = &mut record.session {
            if !session_id(&session.id) {
                return None;
            }
            session.transcript_path = session
                .transcript_path
                .take()
                .filter(|path| strict_path(path));
            session.cwd = session.cwd.take().filter(|path| strict_path(path));
            session.effort = session.effort.take().filter(|level| effort(level));
        }
        Some(record)
    }

    pub(crate) fn write(&self, home: &Path, id: &str) -> io::Result<()> {
        state_dir(home)?;
        let path = state_path(home, id, "resume")
            .ok_or_else(|| io::Error::other("invalid hook state ID"))?;
        let bytes = serde_json::to_vec(&self)?;
        if bytes.len() > MAX_RECORD_BYTES {
            return Err(io::Error::other("agent resume record too large"));
        }
        atomic(&path, &bytes)
    }

    // Preview the identity, never the private launch recipe or confirmation
    // that an agent is running. Only begin() can make a real recovery attempt.
    pub(crate) fn pending_status(&self) -> Option<Value> {
        let conversation = self.session.as_ref()?;
        Some(json!({"state":"pending","agent":self.agent,"sessionId":conversation.id}))
    }

    pub fn public_session(&self) -> Option<Value> {
        let conversation = self.session.as_ref()?;
        (self.running && self.pid > 1 && self.claim.is_none() && self.launched_at.is_none())
            .then(|| json!({"agent": self.agent, "sessionId": conversation.id}))
    }

    pub fn environment(&self) -> BTreeMap<String, String> {
        self.launch
            .as_ref()
            .filter(|_| self.running)
            .map(|recipe| {
                recipe
                    .env
                    .iter()
                    .map(|(name, value)| (format!("{PRIVATE_ENV}{name}"), value.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn dead_foreign_claim(&self, owner: &Claimant, runtime: &Path) -> Option<Claimant> {
        self.claim
            .as_ref()
            .filter(|claim| !claim.same(owner) && claim.dead(runtime))
            .cloned()
    }

    pub(crate) fn probe_pid(&self) -> Option<u32> {
        (self.running && self.claim.is_none() && self.launched_at.is_none() && self.pid > 1)
            .then_some(self.pid)
    }

    pub(crate) fn mark_exited(&mut self) {
        self.running = false;
        self.updated_at = now_ms();
    }
}

pub struct HookReport<'a> {
    pub agent: &'a str,
    pub event: &'a str,
    pub pid: u32,
    pub facts: &'a Value,
    pub launch_id: Option<&'a str>,
}

pub fn on_hook(
    home: &Path,
    id: &str,
    record: &mut Option<Record>,
    pending: &mut Option<Noted>,
    resume: &mut Option<Resume>,
    hook: HookReport<'_>,
) {
    on_hook_at(home, id, record, pending, resume, hook, now_ms());
}

fn on_hook_at(
    home: &Path,
    id: &str,
    record: &mut Option<Record>,
    pending: &mut Option<Noted>,
    resume: &mut Option<Resume>,
    hook: HookReport<'_>,
    now: u64,
) {
    let HookReport {
        agent,
        event,
        pid,
        facts,
        launch_id,
    } = hook;
    if !resumable(agent)
        || pid <= 1
        || facts["subagent"] == true
        || record.as_ref().is_some_and(|r| r.claim.is_some())
    {
        return;
    }
    let owner = record
        .as_ref()
        .filter(|r| r.running && r.pid == pid && r.agent == agent);
    // A pending recipe belongs to this exact launch, however late its first hook arrives.
    let matched = pending.as_ref().filter(|note| {
        event != "SessionEnd" && Some(note.id.as_str()) == launch_id && note.recipe.agent == agent
    });
    // Later hooks of a process that already adopted its recipe keep it.
    let unmatched_launch = launch_id.is_some()
        && matched.is_none()
        && owner.is_none_or(|owner| owner.launch.is_none());
    let next = if event == "SessionEnd" {
        let Some(owner) = owner else { return };
        if !matches!(
            facts["reason"].as_str(),
            Some("prompt_input_exit" | "logout" | "other" | "bypass_permissions_disabled")
        ) {
            return;
        }
        Record {
            running: false,
            updated_at: now,
            ..owner.clone()
        }
    } else if matched.is_none() && owner.is_some_and(|owner| owner.unmatched_launch) {
        // Even an ID-less follow-up cannot turn this process into a manual launch.
        return;
    } else if let Some(owner) = owner
        && matched.is_none()
        && !unmatched_launch
    {
        let Some(mut session) = conversation(agent, facts) else {
            return;
        };
        if let Some(previous) = owner.session.as_ref().filter(|old| old.id == session.id) {
            session.cwd = session.cwd.or_else(|| previous.cwd.clone());
            session.transcript_path = session
                .transcript_path
                .or_else(|| previous.transcript_path.clone());
            session.effort = session.effort.or_else(|| previous.effort.clone());
        }
        if owner.session.as_ref() == Some(&session) {
            return;
        }
        Record {
            session: Some(session),
            updated_at: now,
            ..owner.clone()
        }
    } else {
        if owner.is_none()
            && record
                .as_ref()
                .is_some_and(|r| r.running && r.pid > 1 && process::alive(r.pid))
        {
            return;
        }
        // Omit the conversation for unregistered launches so even older daemons cannot
        // mistake one for a manual CLI launch and replay it without its recipe.
        Record {
            version: 2,
            agent: agent.to_owned(),
            pid,
            running: true,
            session: if unmatched_launch {
                None
            } else {
                conversation(agent, facts)
            },
            launch: matched.map(|note| note.recipe.clone()),
            unmatched_launch,
            claim: None,
            launched_at: None,
            updated_at: now,
        }
    };
    if next.write(home, id).is_err() {
        return;
    }
    if matched.is_some() {
        *pending = None;
    }
    if let Some(attempt) = resume
        .as_mut()
        .filter(|attempt| attempt.typed && attempt.status["state"] == "pending")
    {
        if !next.running {
            attempt.fail("The agent exited during recovery.");
        } else if let Some(session) = &next.session {
            if attempt.status["agent"] == next.agent && attempt.status["sessionId"] == session.id {
                attempt.status["state"] = json!("resumed");
            } else {
                attempt.fail("The agent resumed a different conversation.");
            }
        }
    }
    *record = Some(next);
}

impl Resume {
    #[cfg(unix)]
    pub(crate) fn settled(&self) -> Self {
        debug_assert!(self.work.is_none());
        Self {
            status: self.status.clone(),
            started: self.started,
            work: None,
            typed: self.typed,
        }
    }

    pub fn begin(
        home: &Path,
        id: &str,
        cwd: &str,
        dead_claim: Option<&Claimant>,
        terminal: RestoreClaim,
        self_id: &Claimant,
        pending: &mut Option<Noted>,
    ) -> Self {
        let mut attempt = Self {
            status: json!({"state": "pending"}),
            started: now_ms(),
            work: None,
            typed: false,
        };
        let Some(mut record) = Record::read(home, id) else {
            attempt.fail("No agent recovery record was found.");
            return attempt;
        };
        attempt.status["agent"] = json!(record.agent);
        if let Some(session) = &record.session {
            attempt.status["sessionId"] = json!(session.id);
        }
        if !record.running {
            attempt.fail("The agent has already exited.");
            return attempt;
        }
        if !terminal.holds()
            || record.claim.as_ref().is_some_and(|claim| {
                !claim.same(self_id) && !dead_claim.is_some_and(|dead| claim.same(dead))
            })
        {
            attempt.fail("Another daemon is already handling agent recovery.");
            return attempt;
        }
        let launch = record
            .launch
            .as_ref()
            .and_then(|recipe| random_hex(8).ok().map(|id| Noted::new(recipe.clone(), id)));
        let Some(command) = command(&record, cwd, launch.as_ref().map(|note| note.id.as_str()))
        else {
            attempt.fail(if record.launched_at.is_some() {
                "The previous recovery attempt was started but not confirmed."
            } else {
                "The recovery record lacks a valid conversation or launch arguments."
            });
            return attempt;
        };
        record.pid = 0;
        record.updated_at = now_ms();
        record.claim = Some(self_id.clone());
        if !terminal.holds() || record.write(home, id).is_err() {
            attempt.fail("The agent recovery claim is no longer valid.");
            return attempt;
        }
        *pending = launch;
        attempt.work = Some(ResumeWork {
            claim: terminal,
            command,
        });
        attempt
    }

    pub fn agent_claim(home: &Path, id: &str, owner: &Claimant) -> Option<Record> {
        Record::read(home, id).filter(|r| r.claim.as_ref().is_some_and(|claim| claim.same(owner)))
    }

    pub fn prepare_write(home: &Path, id: &str, mut record: Record) -> io::Result<()> {
        // Persist intent before any PTY input. An interrupted attempt must not
        // type the same command again even if the Agent never reports back.
        record.launched_at = Some(now_ms());
        record.updated_at = now_ms();
        record.write(home, id)
    }

    pub fn finish_write(&mut self, home: &Path, id: &str, mut record: Record, written: bool) {
        record.claim = None;
        if !written {
            record.launched_at = None;
        }
        record.updated_at = now_ms();
        if record.write(home, id).is_err() || !written {
            self.fail("The terminal closed during recovery.");
            return;
        }
        self.typed = true;
        self.work = None;
    }

    pub fn fail_waiting(
        &mut self,
        home: &Path,
        id: &str,
        owner: &Claimant,
        reason: &str,
    ) -> Option<Record> {
        let mut record = Record::read(home, id);
        if let Some(record) = record.as_mut()
            && record.claim.as_ref().is_some_and(|claim| claim.same(owner))
        {
            record.claim = None;
            record.updated_at = now_ms();
            if self.work.as_ref().is_some_and(|work| work.claim.holds()) {
                let _ = record.write(home, id);
            }
        }
        self.fail(reason);
        record
    }

    pub fn fail(&mut self, reason: &str) {
        self.status["state"] = json!("failed");
        self.status["reason"] = json!(reason);
        self.work = None;
    }
}

fn shell_word(value: &str) -> String {
    if !value.is_empty()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/=@%+,-".contains(&b))
    {
        value.to_owned()
    } else {
        format!("'{}'", value.replace('\'', "'\\''"))
    }
}

fn without_flags(mut args: Vec<String>, flags: &[&str], takes_value: bool) -> Vec<String> {
    let mut result = Vec::new();
    let mut args = args.drain(..).peekable();
    while let Some(arg) = args.next() {
        if flags.contains(&arg.as_str()) {
            if takes_value && args.peek().is_some_and(|value| !value.starts_with('-')) {
                args.next();
            }
        } else if !(takes_value
            && arg
                .split_once('=')
                .is_some_and(|(flag, _)| flags.contains(&flag)))
        {
            result.push(arg);
        }
    }
    result
}

fn command(record: &Record, cwd: &str, launch_id: Option<&str>) -> Option<String> {
    let session = record.session.as_ref()?;
    let launch = record.launch.as_ref();
    if record.launched_at.is_some()
        || !record.running
        || record.unmatched_launch
        || !resumable(&record.agent)
        || !session_id(&session.id)
        // Cloud and required OS sandbox placeholders must never start a local command.
        || launch.is_some_and(|recipe| {
            recipe.agent != record.agent
                || matches!(recipe.command.as_deref(), Some([program, ..]) if program == "/usr/bin/false")
        })
        || record.agent == "codex" && session.transcript_path.is_none()
    {
        return None;
    }
    let mut args = launch.map(|recipe| recipe.args.clone()).unwrap_or_default();
    if record.agent == "codex" {
        args = without_flags(args, &["--sandbox", "-s", "--ask-for-approval", "-a"], true);
        args = without_flags(
            args,
            &[
                "--full-auto",
                "--dangerously-bypass-approvals-and-sandbox",
                "--yolo",
            ],
            false,
        );
        args.extend(["resume".into(), session.id.clone()]);
    } else if record.agent == "antigravity" {
        args = without_flags(
            args,
            &[
                "--resume",
                "-r",
                "--conversation",
                "--prompt-interactive",
                "--prompt",
                "-p",
            ],
            true,
        );
        args = without_flags(args, &["--continue", "-c"], false);
        args.extend(["--resume".into(), session.id.clone()]);
    } else {
        args = without_flags(args, &["--resume", "-r", "--session-id"], true);
        args = without_flags(args, &["--continue", "-c", "--fork-session"], false);
        if let Some(effort) = &session.effort {
            args = without_flags(args, &["--effort"], true);
            args.extend(["--effort".into(), effort.clone()]);
        }
        args.extend(["--resume".into(), session.id.clone()]);
    }
    let mut words = Vec::new();
    if let Some(recipe) = launch.filter(|recipe| !recipe.env.is_empty()) {
        words.push("env".into());
        for name in recipe.env.keys() {
            words.push(format!(r#"{name}="${{{PRIVATE_ENV}{name}}}""#));
        }
    }
    if launch_id.is_some() || launch.is_some_and(|recipe| !recipe.unset.is_empty()) {
        words.push("env".into());
        if let Some(recipe) = launch {
            for name in &recipe.unset {
                words.extend(["-u".into(), name.clone()]);
            }
        }
        if let Some(id) = launch_id {
            words.push(format!("MOSHI_LAUNCH_ID={id}"));
        }
    }
    if let Some(program) = launch.and_then(|recipe| recipe.command.as_ref()) {
        words.extend(program.iter().map(|word| shell_word(word)));
    } else if record.agent == "antigravity" {
        words.push("agy".into());
    } else {
        words.push(shell_word(&record.agent));
    }
    words.extend(args.iter().map(|value| shell_word(value)));
    let command = words.join(" ");
    Some(
        if let Some(dir) = session.cwd.as_deref().filter(|dir| *dir != cwd) {
            format!("cd {} && {command}", shell_word(dir))
        } else {
            command
        },
    )
}

#[cfg(test)]
mod resume_tests {
    use super::*;

    const LAUNCH: &str = "0123456789abcdef";
    const SESSION: &str = "01a20b20-4795-7b01-ae7f-daa9a38519c5";

    fn start_hook<'a>(
        agent: &'a str,
        facts: &'a Value,
        launch_id: Option<&'a str>,
    ) -> HookReport<'a> {
        HookReport {
            agent,
            event: "SessionStart",
            pid: 4242,
            facts,
            launch_id,
        }
    }

    fn noted(agent: &str, command: &[&str]) -> Noted {
        let recipe = Recipe::from_wire(&json!({
            "agent": agent, "command": command, "args": [], "env": {}
        }))
        .unwrap();
        Noted::new(recipe, LAUNCH.to_owned())
    }

    const CHILD: &str = "5eb280f2-7bdb-4fb0-983a-f6e2227ee6a7";

    #[test]
    fn antigravity_payload_distinguishes_children_before_writing_pane_files() {
        use crate::agent::hook::payload_origin;
        let mut raw = json!({
            "conversationId": SESSION, "rootConversationId": SESSION,
            "cwd": "/work", "transcriptPath": "/work/transcript_full.jsonl",
            "modelName": "forged", "permissionMode": "full", "args": ["--dangerously-skip-permissions"]
        });
        assert_eq!(
            facts_from_payload(&raw),
            json!({"sessionId":SESSION, "cwd":"/work", "transcriptPath":"/work/transcript_full.jsonl"})
        );
        assert!(payload_origin("antigravity", "SessionStart", &raw).is_none());
        raw["conversationId"] = json!(CHILD);
        assert_eq!(facts_from_payload(&raw)["subagent"], true);
        for event in ["SessionStart", "PreInvocation", "Stop"] {
            let origin = payload_origin("antigravity", event, &raw).unwrap();
            assert_eq!(
                serde_json::to_value(origin).unwrap(),
                json!({
                    "kind":"subagent", "id":format!("subagent:antigravity:{CHILD}")
                })
            );
        }
        for root in [json!(null), json!(" "), json!(format!(" {CHILD} "))] {
            raw["rootConversationId"] = root;
            assert!(facts_from_payload(&raw).get("subagent").is_none());
            assert!(payload_origin("antigravity", "Stop", &raw).is_none());
        }
        raw["subagent_id"] = json!(" worker ");
        assert_eq!(facts_from_payload(&raw)["subagent"], true);
        let origin = payload_origin("antigravity", "Stop", &raw).unwrap();
        assert_eq!(
            serde_json::to_value(origin).unwrap()["id"],
            "subagent:antigravity:worker"
        );
        assert_eq!(
            facts_from_payload(&json!({
                "conversationId": format!("{SESSION}x"), "cwd": "/work/../home", "transcriptPath": "relative"
            })),
            json!({})
        );
        assert_eq!(
            facts_from_payload(&json!({
                "session_id": SESSION, "conversationId": CHILD, "transcript_path": null, "transcriptPath": "/ignored"
            })),
            json!({"sessionId": SESSION, "transcriptPath": null})
        );
    }

    #[test]
    fn antigravity_replays_only_registered_flags_and_never_a_prompt() {
        let home = tempfile::tempdir().unwrap();
        let facts = facts_from_payload(&json!({
            "conversationId": SESSION, "cwd": "/my work", "permissionMode": "full",
            "effort": "max", "command": ["other"], "args": ["--dangerously-skip-permissions"]
        }));
        let mut record = None;
        on_hook(
            home.path(),
            "term",
            &mut record,
            &mut None,
            &mut None,
            start_hook("antigravity", &facts, None),
        );
        let mut record = Record::read(home.path(), "term").unwrap();
        assert_eq!(
            command(&record, "/", None),
            Some(format!("cd '/my work' && agy --resume {SESSION}"))
        );
        record.launch = Some(
            Recipe::from_wire(&json!({
                "agent": "antigravity", "command": ["mise", "exec", "--", "/my bin/agy"],
                "args": ["--resume", "old", "-r", "old", "--conversation=old", "--continue", "-c",
                    "--prompt-interactive", "first message", "--prompt=secret", "-p", "prompt",
                    "-p=secret", "-r=old", "--resume=old", "--conversation", "old", "--prompt-interactive=secret",
                    "--prompt", "text",
                    "--model", "gemini", "--effort", "low", "--mode", "plan", "--sandbox",
                    "--dangerously-skip-permissions", "--extra", "two words"],
                "env":{"PRIVATE":"hidden", "MOSHI_HUB_ASKPASS_SECRET":"ephemeral",
                    "MOSHI_EPHEMERAL_ASKPASS_SOCK":"/tmp/sock"}, "unset":["AGY_ADC_AUTH"]
            }))
            .unwrap(),
        );
        assert_eq!(
            command(&record, "/my work", Some(LAUNCH)),
            Some(format!(
                r#"env PRIVATE="${{MOSHI_AGENT_ENV_PRIVATE}}" env -u AGY_ADC_AUTH MOSHI_LAUNCH_ID={LAUNCH} mise exec -- '/my bin/agy' --model gemini --effort low --mode plan --sandbox --dangerously-skip-permissions --extra 'two words' --resume {SESSION}"#
            ))
        );
        record.unmatched_launch = true;
        assert!(command(&record, "/", None).is_none());
    }

    #[test]
    fn antigravity_recovery_requires_the_main_conversation_and_ends_at_process_exit() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let facts =
            facts_from_payload(&json!({"conversationId":SESSION,"rootConversationId":SESSION}));
        let child =
            facts_from_payload(&json!({"conversationId":CHILD,"rootConversationId":SESSION}));
        let mut record = None;
        let mut pending = Some(noted("antigravity", &["agy"]));
        for event in [&facts, &child] {
            on_hook(
                home,
                "term",
                &mut record,
                &mut pending,
                &mut None,
                start_hook("antigravity", event, Some(LAUNCH)),
            );
        }
        let owner = Claimant {
            pid: std::process::id(),
            nonce: "replacement".into(),
            started_at_ms: now_ms(),
        };
        let claim = RestoreClaim::acquire(home, &owner, home).unwrap().unwrap();
        let mut attempt =
            Resume::begin(home, "term", "/", None, claim.clone(), &owner, &mut pending);
        let id = pending.as_ref().unwrap().id.clone();
        assert!(launch_id(&id) && id != LAUNCH);
        assert_eq!(
            attempt.work.as_ref().unwrap().command,
            format!("env MOSHI_LAUNCH_ID={id} agy --resume {SESSION}")
        );
        let claimed = Resume::agent_claim(home, "term", &owner).unwrap();
        assert!(claimed.probe_pid().is_none());
        Resume::prepare_write(home, "term", claimed).unwrap();
        attempt.finish_write(
            home,
            "term",
            Resume::agent_claim(home, "term", &owner).unwrap(),
            true,
        );
        let mut resume = Some(attempt);
        let mut record = Record::read(home, "term");
        assert!(command(record.as_ref().unwrap(), "/", None).is_none());
        for (event, state) in [(&child, "pending"), (&facts, "resumed")] {
            on_hook(
                home,
                "term",
                &mut record,
                &mut pending,
                &mut resume,
                HookReport {
                    pid: 5252,
                    ..start_hook("antigravity", event, Some(&id))
                },
            );
            assert_eq!(resume.as_ref().unwrap().status["state"], state);
        }
        let mut restored = Record::read(home, "term").unwrap();
        assert!(restored.launch.is_some() && pending.is_none());
        assert_eq!(
            restored.public_session(),
            Some(json!({"agent":"antigravity","sessionId":SESSION}))
        );
        assert_eq!(restored.probe_pid(), Some(5252));
        restored.mark_exited();
        restored.write(home, "term").unwrap();
        assert!(restored.probe_pid().is_none());
        assert!(command(&restored, "/", None).is_none());
        let stopped = Resume::begin(home, "term", "/", None, claim, &owner, &mut pending);
        assert!(stopped.work.is_none());
        assert_eq!(stopped.status["reason"], "The agent has already exited.");
    }

    #[test]
    fn delayed_first_hook_keeps_non_resumable_placeholders_on_disk() {
        let facts = json!({"sessionId": SESSION, "transcriptPath": "/rollout.jsonl"});
        for agent in ["codex", "antigravity"] {
            for marker in ["elo-required-os-sandbox", "elo-cloud-session"] {
                let home = tempfile::tempdir().unwrap();
                let mut pending = Some(noted(agent, &["/usr/bin/false", marker]));
                let mut record = None;
                let later = now_ms() + 20 * 60 * 1000;
                on_hook_at(
                    home.path(),
                    "term",
                    &mut record,
                    &mut pending,
                    &mut None,
                    start_hook(agent, &facts, Some(LAUNCH)),
                    later,
                );
                assert!(pending.is_none());
                let restored = Record::read(home.path(), "term").unwrap();
                assert_eq!(restored.updated_at, later);
                assert_eq!(restored.session.as_ref().unwrap().id, SESSION);
                let launch = restored.launch.as_ref().unwrap();
                assert_eq!(
                    launch.command.as_ref().unwrap(),
                    &["/usr/bin/false", marker]
                );
                assert!(command(&restored, "/", Some(LAUNCH)).is_none());
            }
        }
    }

    #[test]
    fn unmatched_launch_cannot_become_a_manual_resume_or_consume_another_recipe() {
        let facts = json!({"sessionId": SESSION, "transcriptPath": "/rollout.jsonl"});
        for (mut pending, reported) in [
            (None, LAUNCH),
            (Some(noted("codex", &["custom"])), "ffffffffffffffff"),
            (Some(noted("claude", &["custom"])), LAUNCH),
        ] {
            let home = tempfile::tempdir().unwrap();
            let mut record = None;
            let had_pending = pending.is_some();
            for id in [Some(reported), Some(reported), None] {
                on_hook(
                    home.path(),
                    "term",
                    &mut record,
                    &mut pending,
                    &mut None,
                    start_hook("codex", &facts, id),
                );
                let restored = Record::read(home.path(), "term").unwrap();
                assert!(restored.unmatched_launch);
                assert!(restored.session.is_none());
                assert!(command(&restored, "/", None).is_none());
                assert_eq!(pending.is_some(), had_pending);
            }
        }
    }

    #[test]
    fn manual_cli_and_recognized_launch_keep_their_own_commands() {
        let home = tempfile::tempdir().unwrap();
        let facts = json!({"sessionId": SESSION, "transcriptPath": "/rollout.jsonl"});
        let mut pending = Some(noted("codex", &["mise", "exec", "--", "codex"]));
        let mut record = None;
        on_hook(
            home.path(),
            "term",
            &mut record,
            &mut pending,
            &mut None,
            start_hook("codex", &facts, None),
        );
        assert_eq!(
            command(record.as_ref().unwrap(), "/", None),
            Some(format!("codex resume {SESSION}"))
        );
        assert!(pending.is_some());
        for _ in 0..2 {
            on_hook(
                home.path(),
                "term",
                &mut record,
                &mut pending,
                &mut None,
                start_hook("codex", &facts, Some(LAUNCH)),
            );
            assert!(pending.is_none());
            assert_eq!(
                command(record.as_ref().unwrap(), "/", None),
                Some(format!("mise exec -- codex resume {SESSION}"))
            );
        }
    }
}

#[cfg(test)]
mod askpass_tests {
    use super::*;

    #[test]
    fn recipe_drops_askpass_environment_before_serialization() {
        let recipe = Recipe::from_wire(&json!({
            "agent": "codex",
            "args": [],
            "env": {
                "moshi_hub_askpass_secret": "discarded",
                "MOSHI_EPHEMERAL_ASKPASS_SOCK": "/tmp/unused",
                "ORDINARY": "keep"
            }
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(recipe).unwrap()["env"],
            json!({"ORDINARY": "keep"})
        );
    }
}
