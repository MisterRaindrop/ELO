use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use elo_protocol::error::{CoreError, CoreResult, ErrorCode};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use time::{
    OffsetDateTime, PrimitiveDateTime, Time, UtcOffset, format_description::well_known::Rfc3339,
};
use tokio::task::{JoinHandle, JoinSet};

use crate::config::Location;
use crate::engine::{AutopilotEngine, CreateRun, RunState};
use crate::forge::{ForgeBinding, ForgeInstance, ForgeProvider, validate_repo_path};
use crate::policy::read_only_command_verdict;
use crate::process::{Cancellation, ensure_success, request};
use crate::store::{Entity, nonempty};

const MAX_WATCHER_RESULTS: usize = 20;

#[derive(Clone)]
pub struct LoopScheduler {
    engine: AutopilotEngine,
    forge: Option<Arc<dyn ForgeProvider>>,
    in_flight: Arc<std::sync::Mutex<HashSet<String>>>,
    timezone: UtcOffset,
}

impl LoopScheduler {
    pub fn new(engine: AutopilotEngine) -> Self {
        Self {
            engine,
            forge: None,
            in_flight: Arc::default(),
            timezone: UtcOffset::UTC,
        }
    }

    pub fn with_forge(mut self, forge: Arc<dyn ForgeProvider>) -> Self {
        self.forge = Some(forge);
        self
    }

    pub fn with_timezone(mut self, timezone: UtcOffset) -> Self {
        self.timezone = timezone;
        self
    }

    pub async fn tick(&self, now: OffsetDateTime) -> CoreResult<Vec<String>> {
        let mut triggered = Vec::new();
        let now = now.to_offset(self.timezone);
        for record in self.engine.store().list(Entity::Loop, None)? {
            if record["enabled"] != true {
                continue;
            }
            let id = nonempty(&record["id"], "id")?;
            match self.evaluate(id, now, false).await {
                Ok(ids) => triggered.extend(ids),
                Err(error) => self.record_error(id, now, &error)?,
            }
        }
        Ok(triggered)
    }

    pub async fn run_now(&self, id: &str) -> CoreResult<Vec<String>> {
        let now = OffsetDateTime::now_utc().to_offset(self.timezone);
        let result = self.evaluate(id, now, true).await;
        if let Err(error) = &result
            && error.code != ErrorCode::NotFound
        {
            self.record_error(id, now, error)?;
        }
        result
    }

    async fn evaluate(
        &self,
        id: &str,
        now: OffsetDateTime,
        force: bool,
    ) -> CoreResult<Vec<String>> {
        {
            let mut in_flight = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            if !in_flight.insert(id.into()) {
                return Ok(Vec::new());
            }
        }
        let _guard = LoopCheck {
            in_flight: &self.in_flight,
            id,
        };
        let store = self.engine.store();
        let record = store.require(Entity::Loop, id)?;
        let project_id = nonempty(&record["projectId"], "projectId")?;
        let runs = store.list(Entity::Run, Some(project_id))?;
        if !is_due(&record, &runs, now, force)? {
            return Ok(Vec::new());
        }

        let candidates = if record["triggerKind"] == "watcher" {
            let project = store.require(Entity::Project, project_id)?;
            tokio::time::timeout(
                Duration::from_secs(30),
                self.watch(&record["watcher"], &project),
            )
            .await
            .map_err(|_| CoreError::new(ErrorCode::Timeout, "Autopilot watcher timed out"))??
        } else {
            vec![WatchCandidate {
                detail: None,
                fingerprint: None,
            }]
        };

        let created = store.transaction(|r| {
            let current = r.require(Entity::Loop, id)?;
            let runs = r.list(Entity::Run, Some(project_id))?;
            // The loop might have been edited while an external watcher ran.
            if current["updatedAt"] != record["updatedAt"] || !is_due(&current, &runs, now, force)? {
                return Ok(Vec::new());
            }
            let mut ids = Vec::new();
            let mut last_fingerprint = current["lastFingerprint"].clone();
            let mut seen: HashSet<_> = runs.iter().filter(|r| r["loopId"] == id)
                .filter_map(|r| r["fingerprint"].as_str().map(str::to_owned)).collect();
            for candidate in candidates {
                if let Some(key) = &candidate.fingerprint
                    && (last_fingerprint == *key || !seen.insert(key.clone())) { continue; }
                let mut goal = nonempty(&current["prompt"], "prompt")?.to_owned();
                if let Some(detail) = candidate.detail {
                    goal.push_str("\n\n");
                    goal.extend(detail.chars().take(12_000));
                }
                let run = self.engine.create_run_in(r, CreateRun {
                    project_id:project_id.into(), goal, title:string(&current, "name"),
                    kind:string(&current,"runKind"), trigger:if force { Some("manual".into()) } else { string(&current,"triggerKind") },
                    loop_id:Some(id.into()), task_id:None, read_only:current["readOnly"].as_bool(),
                    backend:string(&current,"backend"), model:string(&current,"model"), effort:string(&current,"effort"),
                    verify_commands:serde_json::from_value(current["verifyCommands"].clone())
                        .map_err(|e| CoreError::invalid_argument(e.to_string()))?,
                    cross_review_enabled:current["crossReviewEnabled"].as_bool(), fingerprint:candidate.fingerprint.clone(),
                })?;
                if let Some(fingerprint) = candidate.fingerprint { last_fingerprint = json!(fingerprint); }
                ids.push(nonempty(&run["id"], "id")?.to_owned());
            }
            r.update(Entity::Loop, id, json!({"lastTriggeredAt":timestamp(now)?, "lastFingerprint":last_fingerprint, "lastError":null}))?;
            Ok(ids)
        })?;
        self.engine.wake();
        Ok(created)
    }

    fn record_error(&self, id: &str, now: OffsetDateTime, error: &CoreError) -> CoreResult<()> {
        match self.engine.store().update(
            Entity::Loop,
            id,
            json!({"lastTriggeredAt":timestamp(now)?,"lastError":error.message}),
        ) {
            Err(error) if error.code == ErrorCode::NotFound => Ok(()),
            result => result.map(drop),
        }
    }

    async fn watch(&self, watcher: &Value, project: &Value) -> CoreResult<Vec<WatchCandidate>> {
        let kind = nonempty(&watcher["kind"], "watcher.kind")?;
        if kind == "command" {
            let command = nonempty(&watcher["command"], "watcher.command")?;
            let decision = read_only_command_verdict(command, self.engine.language());
            if !decision.allowed {
                return Err(CoreError::forbidden(decision.reason.unwrap_or_default()));
            }
            let location = Location::from_project(project)?;
            let shell = if location.is_local() {
                crate::verification::Shell::local()
            } else {
                crate::verification::Shell::Posix
            };
            let (executable, args) = shell.invocation(command);
            let output = self
                .engine
                .runner()
                .exec_command(request(
                    &location,
                    nonempty(&project["path"], "path")?,
                    &executable,
                    args,
                    Duration::from_secs(20),
                ))
                .await?;
            ensure_success(&output, "Autopilot watcher")?;
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Ok(if stdout.trim().is_empty() {
                Vec::new()
            } else {
                vec![WatchCandidate::new(kind, stdout.trim(), stdout.trim())]
            });
        }
        let provider = self.forge.as_ref().ok_or_else(|| {
            CoreError::new(ErrorCode::Unavailable, "No forge provider configured")
        })?;
        let binding: ForgeBinding = serde_json::from_value(project["forge"].clone())
            .map_err(|_| CoreError::invalid_argument("Watcher project has no forge binding"))?;
        let forge: ForgeInstance = serde_json::from_value(
            self.engine
                .store()
                .require(Entity::Forge, &binding.forge_id)?,
        )
        .map_err(|e| CoreError::invalid_argument(e.to_string()))?;
        if binding.kind != forge.kind {
            return Err(CoreError::invalid_argument(
                "Forge binding kind does not match the forge",
            ));
        }
        let repo = validate_repo_path(&binding.repo_path)?;
        let candidates = match kind {
            "forge_prs" => provider
                .list_pull_requests(&forge, repo, MAX_WATCHER_RESULTS)
                .await?
                .iter()
                .filter(|pr| pr.state == "open" && !pr.draft)
                .map(|pr| {
                    WatchCandidate::new(
                        kind,
                        &format!("{repo}:{}:{}", pr.id, pr.head_sha),
                        &format!("{}\n{}", pr.title, pr.url),
                    )
                })
                .collect(),
            "forge_ci_failed" => provider
                .list_failed_checks(
                    &forge,
                    repo,
                    watcher["branch"].as_str(),
                    MAX_WATCHER_RESULTS,
                )
                .await?
                .iter()
                .map(|check| {
                    WatchCandidate::new(
                        kind,
                        &format!(
                            "{repo}:{}:{}",
                            check.id,
                            check.commit_sha.as_deref().unwrap_or_default()
                        ),
                        &format!(
                            "{}\n{}\n{}",
                            check.name,
                            check.url.as_deref().unwrap_or_default(),
                            check.log_excerpt.as_deref().unwrap_or_default()
                        ),
                    )
                })
                .collect(),
            "forge_issues" => {
                let labels: Option<Vec<String>> = serde_json::from_value(watcher["labels"].clone())
                    .map_err(|e| CoreError::invalid_argument(e.to_string()))?;
                provider
                    .list_issues(
                        &forge,
                        repo,
                        &labels.unwrap_or_default(),
                        MAX_WATCHER_RESULTS,
                    )
                    .await?
                    .iter()
                    .map(|issue| {
                        WatchCandidate::new(
                            kind,
                            &format!("{repo}:{}:{}", issue.id, issue.updated_at),
                            &format!("{}\n{}\n{}", issue.title, issue.url, issue.body),
                        )
                    })
                    .collect()
            }
            _ => return Err(CoreError::invalid_argument("Unknown watcher kind")),
        };
        Ok(candidates)
    }
}

struct WatchCandidate {
    fingerprint: Option<String>,
    detail: Option<String>,
}

impl WatchCandidate {
    fn new(kind: &str, key: &str, detail: &str) -> Self {
        Self {
            fingerprint: Some(hex::encode(Sha256::digest(format!("{kind}\0{key}")))),
            detail: Some(detail.into()),
        }
    }
}

struct LoopCheck<'a> {
    in_flight: &'a std::sync::Mutex<HashSet<String>>,
    id: &'a str,
}

impl Drop for LoopCheck<'_> {
    fn drop(&mut self) {
        self.in_flight
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(self.id);
    }
}

fn is_due(record: &Value, runs: &[Value], now: OffsetDateTime, force: bool) -> CoreResult<bool> {
    if !force && record["enabled"] != true {
        return Ok(false);
    }
    let kind = record["triggerKind"].as_str().unwrap_or_default();
    let loop_runs: Vec<_> = runs
        .iter()
        .filter(|run| run["loopId"] == record["id"])
        .collect();
    let active = loop_runs.iter().any(|run| {
        matches!(
            run["state"].as_str(),
            Some(
                "queued"
                    | "preparing"
                    | "running"
                    | "verifying"
                    | "cross_reviewing"
                    | "waiting_decision"
                    | "waiting_approval"
                    | "rate_limited"
                    | "paused"
            )
        )
    });
    if active && (!force || kind == "continuous") {
        return Ok(false);
    }
    if force {
        return Ok(true);
    }
    let last = parse_timestamp(&record["lastTriggeredAt"]);
    if kind == "schedule"
        && let Some(daily) = record["dailyTime"]
            .as_str()
            .map(str::trim)
            .filter(|value| !value.is_empty())
    {
        let parse = |value: &str| {
            (value.len() == 2)
                .then(|| value.parse::<u8>().ok())
                .flatten()
        };
        let time = daily
            .split_once(':')
            .and_then(|(h, m)| Time::from_hms(parse(h)?, parse(m)?, 0).ok())
            .ok_or_else(|| CoreError::invalid_argument("Daily schedules require an HH:MM time"))?;
        let scheduled = PrimitiveDateTime::new(now.date(), time).assume_offset(now.offset());
        return Ok(now >= scheduled && last.is_none_or(|last| last < scheduled));
    }

    let latest_finish = (kind == "continuous")
        .then(|| {
            loop_runs
                .iter()
                .filter_map(|r| parse_timestamp(&r["finishedAt"]))
                .max()
        })
        .flatten();
    let interval = record["intervalMinutes"]
        .as_i64()
        .unwrap_or(15)
        .clamp(1, i64::MAX / 60);
    Ok(last
        .into_iter()
        .chain(latest_finish)
        .max()
        .is_none_or(|last| now - last >= time::Duration::minutes(interval)))
}

fn parse_timestamp(value: &Value) -> Option<OffsetDateTime> {
    OffsetDateTime::parse(value.as_str()?, &Rfc3339).ok()
}

fn timestamp(time: OffsetDateTime) -> CoreResult<String> {
    time.to_offset(UtcOffset::UTC)
        .format(&Rfc3339)
        .map_err(|e| CoreError::internal(e.to_string()))
}

fn string(map: &Value, key: &str) -> Option<String> {
    map[key].as_str().map(str::to_owned)
}

/// Owns the queue pump and caps the number of concurrently executing runs.
pub struct AutopilotScheduler {
    stop: Cancellation,
    task: Option<JoinHandle<CoreResult<()>>>,
}

impl AutopilotScheduler {
    pub fn start(engine: AutopilotEngine, loops: LoopScheduler) -> CoreResult<Self> {
        let lease = engine.scheduler_lease()?;
        engine.recover_interrupted()?;
        let stop = Cancellation::default();
        let cancellation = stop.clone();
        let task = tokio::runtime::Handle::try_current()
            .map_err(|_| {
                CoreError::new(ErrorCode::Unavailable, "Scheduler requires a Tokio runtime")
            })?
            .spawn(async move {
                let _lease = lease;
                pump(engine, loops, cancellation).await
            });
        Ok(Self {
            stop,
            task: Some(task),
        })
    }

    pub async fn shutdown(mut self) -> CoreResult<()> {
        self.stop.cancel();
        if let Some(task) = self.task.take() {
            task.await
                .map_err(|e| CoreError::internal(e.to_string()))??;
        }
        Ok(())
    }
}

impl Drop for AutopilotScheduler {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

async fn pump(engine: AutopilotEngine, loops: LoopScheduler, stop: Cancellation) -> CoreResult<()> {
    let mut jobs = JoinSet::new();
    let mut running = HashMap::new();
    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut loop_checks = JoinSet::new();
    while !stop.is_cancelled() {
        match fill_queue(&engine, &stop, &mut jobs, &mut running) {
            Ok(()) => (),
            Err(error) => {
                tracing::error!(%error, "Autopilot scheduler could not fill the run queue")
            }
        }
        tokio::select! {
            biased;
            () = stop.cancelled() => break,
            result = jobs.join_next_with_id(), if !jobs.is_empty() => match result {
                Some(Ok((task, result))) => {
                    running.remove(&task);
                    if let Err(error) = result && error.code != ErrorCode::Conflict {
                        tracing::warn!(%error, "Autopilot scheduled execution failed");
                    }
                }
                Some(Err(error)) => {
                    running.remove(&error.id());
                    tracing::error!(%error, "Autopilot scheduled task stopped unexpectedly");
                }
                None => (),
            },
            _ = loop_checks.join_next(), if !loop_checks.is_empty() => (),
            _ = tick.tick() => {
                if loop_checks.is_empty() {
                    let loops = loops.clone();
                    loop_checks.spawn(async move {
                        if let Err(error) = loops.tick(OffsetDateTime::now_utc()).await {
                            tracing::warn!(%error, "Autopilot loop check failed");
                        }
                    });
                }
            },
            () = engine.changed().notified() => (),
        }
    }
    loop_checks.shutdown().await;
    while let Some(result) = jobs.join_next().await {
        if let Err(error) = result {
            tracing::error!(%error, "Autopilot scheduled task stopped during shutdown");
        }
    }
    Ok(())
}

fn fill_queue(
    engine: &AutopilotEngine,
    stop: &Cancellation,
    jobs: &mut JoinSet<CoreResult<Value>>,
    running: &mut HashMap<tokio::task::Id, String>,
) -> CoreResult<()> {
    let (max, runs) = engine.store().read(|r| {
        Ok((
            r.settings()?["maxConcurrentRuns"].as_u64().unwrap_or(3),
            r.list(Entity::Run, None)?,
        ))
    })?;
    let resume_rate_limits = engine.store().settings()?["autoResumeRateLimits"] == true;
    for run in runs.into_iter().rev() {
        if running.len() as u64 >= max {
            break;
        }
        let id = nonempty(&run["id"], "id")?;
        if running.values().any(|running| running == id) {
            continue;
        }
        let queued = run["state"] == json!(RunState::Queued);
        let rate_limited = resume_rate_limits
            && run["state"] == json!(RunState::RateLimited)
            && parse_timestamp(&run["rateLimitResetsAt"])
                .is_some_and(|time| time <= OffsetDateTime::now_utc());
        if queued || (rate_limited && engine.resume(id).is_ok()) {
            let id = id.to_owned();
            let engine = engine.clone();
            let job_id = id.clone();
            let stop = stop.clone();
            let task = jobs.spawn(async move { engine.run_once_until(&job_id, &stop).await });
            running.insert(task.id(), id);
        }
    }
    Ok(())
}
