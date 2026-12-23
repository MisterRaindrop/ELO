mod zoneinfo;

pub use zoneinfo::SystemScheduleClock;

use elo_protocol::error::{CoreError, CoreResult};
use serde::{Deserialize, Serialize};
use time::{Date, Duration, OffsetDateTime, Time, UtcOffset, Weekday};

use crate::{require_text, timestamp};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScheduleKind {
    Interval,
    Daily,
    Cron,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MisfirePolicy {
    #[default]
    RunOnce,
    Skip,
    CatchUp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleDraft {
    #[serde(default)]
    pub id: Option<String>,
    pub conversation_id: String,
    pub name: String,
    pub prompt: String,
    pub kind: ScheduleKind,
    #[serde(default)]
    pub interval_minutes: Option<u32>,
    #[serde(default)]
    pub local_time: Option<String>,
    #[serde(default = "utc")]
    pub time_zone: String,
    #[serde(default)]
    pub cron: Option<String>,
    #[serde(default)]
    pub weekdays_only: bool,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub misfire_policy: MisfirePolicy,
    #[serde(default = "default_grace")]
    pub misfire_grace_minutes: u32,
    #[serde(default = "default_retries")]
    pub retry_limit: u32,
    #[serde(default = "default_retry_initial")]
    pub retry_initial_minutes: u32,
    #[serde(default = "default_retry_max")]
    pub retry_max_minutes: u32,
    #[serde(default = "yes")]
    pub notify_on_failure: bool,
}

fn utc() -> String {
    "UTC".into()
}
fn yes() -> bool {
    true
}
fn default_grace() -> u32 {
    60
}
fn default_retries() -> u32 {
    3
}
fn default_retry_initial() -> u32 {
    1
}
fn default_retry_max() -> u32 {
    30
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRecord {
    #[serde(flatten)]
    pub draft: ScheduleDraft,
    pub next_run_at: Option<String>,
    pub last_run_at: Option<String>,
    pub last_run_key: Option<String>,
    pub last_error: Option<String>,
    pub last_execution_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Pending,
    Running,
    Dispatched,
    RetryWait,
    Succeeded,
    Failed,
    Skipped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunTrigger {
    Schedule,
    Manual,
    Retry,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRun {
    pub id: String,
    pub schedule_id: String,
    pub run_key: String,
    pub trigger: RunTrigger,
    pub scheduled_at: String,
    pub state: RunState,
    pub attempt: u32,
    pub next_attempt_at: Option<String>,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub error: Option<String>,
    pub execution_ids: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// The host may supply its IANA timezone database without coupling this crate to the runtime.
pub trait ScheduleClock: Send + Sync {
    fn offset_at(&self, zone: &str, at: OffsetDateTime) -> CoreResult<UtcOffset>;
}

#[derive(Debug, Default)]
pub struct FixedScheduleClock;

impl ScheduleClock for FixedScheduleClock {
    fn offset_at(&self, zone: &str, _: OffsetDateTime) -> CoreResult<UtcOffset> {
        match zone {
            "UTC" | "Etc/UTC" | "GMT" | "Etc/GMT" => Ok(UtcOffset::UTC),
            "Asia/Shanghai" => UtcOffset::from_hms(8, 0, 0).map_err(|_| invalid_schedule()),
            offset if offset.starts_with(['+', '-']) => {
                let (hour, minute) = parse_clock(offset.get(1..).unwrap_or_default())?;
                let sign = if offset.starts_with('-') { -1 } else { 1 };
                UtcOffset::from_hms(hour as i8 * sign, minute as i8 * sign, 0)
                    .map_err(|_| invalid_schedule())
            }
            _ => Err(CoreError::invalid_argument(format!(
                "No timezone data for {zone}"
            ))),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CronExpression {
    minute: Field,
    hour: Field,
    day: Field,
    month: Field,
    weekday: Field,
}

#[derive(Debug, Clone)]
struct Field {
    bits: u64,
    wildcard: bool,
}

impl Field {
    fn parse(value: &str, min: u8, max: u8, names: &[&str]) -> CoreResult<Self> {
        let mut bits = 0u64;
        let number = |value: &str| -> CoreResult<u8> {
            value
                .parse::<u8>()
                .ok()
                .or_else(|| {
                    names
                        .iter()
                        .position(|name| name.eq_ignore_ascii_case(value))
                        .map(|index| min + index as u8)
                })
                .filter(|number| (min..=max).contains(number))
                .ok_or_else(invalid_schedule)
        };
        for group in value.split(',') {
            let (span, step) = if let Some((span, step)) = group.split_once('/') {
                (
                    span,
                    step.parse::<usize>()
                        .ok()
                        .filter(|step| *step > 0 && *step <= 60)
                        .ok_or_else(invalid_schedule)?,
                )
            } else {
                (group, 1)
            };
            let (first, last) = if span == "*" {
                (min, max)
            } else if let Some((first, last)) = span.split_once('-') {
                (number(first)?, number(last)?)
            } else {
                let first = number(span)?;
                (first, if group.contains('/') { max } else { first })
            };
            if first > last {
                return Err(invalid_schedule());
            }
            for item in (first..=last).step_by(step) {
                bits |= 1 << item;
            }
        }
        Ok(Self {
            bits,
            wildcard: value == "*" || value.starts_with("*/"),
        })
    }

    fn contains(&self, value: u8) -> bool {
        self.bits & (1 << value) != 0
    }
}

impl CronExpression {
    pub fn parse(expression: &str) -> CoreResult<Self> {
        require_text(expression, "Cron expression", 256)?;
        let fields: Vec<_> = expression.split_whitespace().collect();
        let [minute, hour, day, month, weekday] = fields[..] else {
            return Err(invalid_schedule());
        };
        let months = [
            "JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC",
        ];
        let weekdays = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
        Ok(Self {
            minute: Field::parse(minute, 0, 59, &[])?,
            hour: Field::parse(hour, 0, 23, &[])?,
            day: Field::parse(day, 1, 31, &[])?,
            month: Field::parse(month, 1, 12, &months)?,
            weekday: Field::parse(weekday, 0, 7, &weekdays)?,
        })
    }

    pub fn matches(&self, local: OffsetDateTime) -> bool {
        self.matches_day(local.date())
            && self.hour.contains(local.hour())
            && self.minute.contains(local.minute())
    }

    fn matches_day(&self, day: Date) -> bool {
        let weekday = day.weekday().number_days_from_sunday();
        let dow = self.weekday.contains(weekday) || weekday == 0 && self.weekday.contains(7);
        let dom = self.day.contains(day.day());
        self.month.contains(day.month().into())
            && if self.day.wildcard || self.weekday.wildcard {
                dom && dow
            } else {
                dom || dow
            }
    }
}

impl ScheduleDraft {
    pub fn validate(&self, clock: &dyn ScheduleClock, now: OffsetDateTime) -> CoreResult<()> {
        require_text(&self.name, "Schedule name", 200)?;
        require_text(&self.prompt, "Schedule prompt", 100_000)?;
        if self.retry_limit > 20
            || !(1..=1440).contains(&self.retry_initial_minutes)
            || !(self.retry_initial_minutes..=43_200).contains(&self.retry_max_minutes)
            || !(1..=43_200).contains(&self.misfire_grace_minutes)
        {
            return Err(invalid_schedule());
        }
        clock.offset_at(&self.time_zone, now)?;
        self.next_after(now, clock)?;
        Ok(())
    }

    /// Strictly after the cursor. A daily time occurs at most once per local calendar day.
    pub fn next_after(
        &self,
        after: OffsetDateTime,
        clock: &dyn ScheduleClock,
    ) -> CoreResult<OffsetDateTime> {
        match self.kind {
            ScheduleKind::Interval => {
                let minutes = self
                    .interval_minutes
                    .filter(|value| (1..=525_600).contains(value))
                    .ok_or_else(invalid_schedule)?;
                after
                    .checked_add(Duration::minutes(i64::from(minutes)))
                    .ok_or_else(invalid_schedule)
            }
            ScheduleKind::Daily => {
                let (hour, minute) = parse_clock(self.local_time.as_deref().unwrap_or("09:00"))?;
                let local = after.to_offset(clock.offset_at(&self.time_zone, after)?);
                let target = Time::from_hms(hour, minute, 0).map_err(|_| invalid_schedule())?;
                for days in 0..=7 {
                    let day = local
                        .date()
                        .checked_add(Duration::days(days))
                        .ok_or_else(invalid_schedule)?;
                    if self.weekdays_only
                        && matches!(day.weekday(), Weekday::Saturday | Weekday::Sunday)
                    {
                        continue;
                    }
                    if days == 0 && local.time() >= target {
                        continue;
                    }
                    let wall = day.with_time(target).assume_utc();
                    if let Some(at) = resolve_wall(wall, &self.time_zone, clock, true)?
                        .into_iter()
                        .find(|at| *at > after)
                    {
                        return Ok(at);
                    }
                }
                Err(invalid_schedule())
            }
            ScheduleKind::Cron => {
                let expression =
                    CronExpression::parse(self.cron.as_deref().ok_or_else(invalid_schedule)?)?;
                let local = after.to_offset(clock.offset_at(&self.time_zone, after)?);
                let mut day = local.date();
                // Eight years cover the longest Gregorian leap-day gap.
                for _ in 0..=8 * 366 {
                    if expression.matches_day(day) {
                        let mut next = None;
                        for hour in (0..24).filter(|hour| expression.hour.contains(*hour)) {
                            for minute in
                                (0..60).filter(|minute| expression.minute.contains(*minute))
                            {
                                let wall = day
                                    .with_hms(hour, minute, 0)
                                    .map_err(|_| invalid_schedule())?
                                    .assume_utc();
                                for at in resolve_wall(wall, &self.time_zone, clock, false)? {
                                    if at > after && next.is_none_or(|next| at < next) {
                                        next = Some(at);
                                    }
                                }
                            }
                        }
                        if let Some(at) = next {
                            return Ok(at);
                        }
                    }
                    day = day.next_day().ok_or_else(invalid_schedule)?;
                }
                Err(invalid_schedule())
            }
        }
    }

    pub fn occurrence_key(
        &self,
        scheduled_at: OffsetDateTime,
        clock: &dyn ScheduleClock,
    ) -> CoreResult<String> {
        if self.kind == ScheduleKind::Daily {
            return Ok(scheduled_at
                .to_offset(clock.offset_at(&self.time_zone, scheduled_at)?)
                .date()
                .to_string());
        }
        let kind = if self.kind == ScheduleKind::Interval {
            "interval"
        } else {
            "cron"
        };
        Ok(format!("{kind}:{}", timestamp(scheduled_at)?))
    }

    pub fn skip_misfire(&self, scheduled_at: OffsetDateTime, now: OffsetDateTime) -> bool {
        self.misfire_policy == MisfirePolicy::Skip
            && now - scheduled_at > Duration::minutes(i64::from(self.misfire_grace_minutes))
    }

    pub fn advance_after(
        &self,
        scheduled_at: OffsetDateTime,
        now: OffsetDateTime,
        clock: &dyn ScheduleClock,
    ) -> CoreResult<OffsetDateTime> {
        let cursor = if self.misfire_policy == MisfirePolicy::CatchUp {
            scheduled_at
        } else {
            now.max(scheduled_at)
        };
        self.next_after(cursor, clock)
    }
}

fn resolve_wall(
    wall: OffsetDateTime,
    zone: &str,
    clock: &dyn ScheduleClock,
    roll_forward: bool,
) -> CoreResult<Vec<OffsetDateTime>> {
    let mut exact = Vec::new();
    let mut later = Vec::new();
    for probe in [wall - Duration::days(1), wall, wall + Duration::days(1)] {
        let offset = clock.offset_at(zone, probe)?;
        let candidate = wall - Duration::seconds(i64::from(offset.whole_seconds()));
        let mapped = candidate
            + Duration::seconds(i64::from(clock.offset_at(zone, candidate)?.whole_seconds()));
        match mapped.cmp(&wall) {
            std::cmp::Ordering::Equal => exact.push(candidate),
            std::cmp::Ordering::Greater if roll_forward && mapped.date() == wall.date() => {
                later.push(candidate)
            }
            _ => {}
        }
    }
    exact.sort_unstable();
    exact.dedup();
    if exact.is_empty()
        && let Some(mut candidate) = later.into_iter().min()
    {
        for _ in 0..1440 {
            let previous = candidate - Duration::minutes(1);
            let mapped = previous
                + Duration::seconds(i64::from(clock.offset_at(zone, previous)?.whole_seconds()));
            if mapped < wall || mapped.date() != wall.date() {
                break;
            }
            candidate = previous;
        }
        exact.push(candidate);
    }
    Ok(exact)
}

fn parse_clock(value: &str) -> CoreResult<(u8, u8)> {
    if value.len() != 5 || value.as_bytes()[2] != b':' {
        return Err(invalid_schedule());
    }
    let (hour, minute) = value.split_once(':').ok_or_else(invalid_schedule)?;
    if !hour
        .bytes()
        .chain(minute.bytes())
        .all(|byte| byte.is_ascii_digit())
    {
        return Err(invalid_schedule());
    }
    let hour = hour.parse::<u8>().map_err(|_| invalid_schedule())?;
    let minute = minute.parse::<u8>().map_err(|_| invalid_schedule())?;
    if hour > 23 || minute > 59 {
        return Err(invalid_schedule());
    }
    Ok((hour, minute))
}

fn invalid_schedule() -> CoreError {
    CoreError::invalid_argument("Invalid schedule or no reachable occurrence")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn interval_draft(time_zone: &str) -> ScheduleDraft {
        ScheduleDraft {
            id: None,
            conversation_id: "conv-1".into(),
            name: "Heartbeat".into(),
            prompt: "Check status".into(),
            kind: ScheduleKind::Interval,
            interval_minutes: Some(30),
            local_time: None,
            time_zone: time_zone.into(),
            cron: None,
            weekdays_only: false,
            enabled: true,
            misfire_policy: MisfirePolicy::RunOnce,
            misfire_grace_minutes: 60,
            retry_limit: 3,
            retry_initial_minutes: 1,
            retry_max_minutes: 30,
            notify_on_failure: true,
        }
    }

    #[test]
    fn interval_schedule_validates_time_zone() {
        let clock = SystemScheduleClock::default();
        let now = OffsetDateTime::UNIX_EPOCH + Duration::days(20_000);
        assert!(interval_draft("UTC").validate(&clock, now).is_ok());
        assert!(interval_draft("Asia/Shanghai").validate(&clock, now).is_ok());
        let err = interval_draft("America/No_Such_City")
            .validate(&clock, now)
            .expect_err("invalid IANA time zone must be rejected for interval schedules");
        assert_eq!(err.code, elo_protocol::error::ErrorCode::InvalidArgument);
    }
}
