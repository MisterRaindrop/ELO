use std::{
    collections::HashMap,
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

use elo_protocol::error::{CoreError, CoreResult};
use time::{Date, Duration, Month, OffsetDateTime, UtcOffset};

use super::{FixedScheduleClock, ScheduleClock};

/// Uses an installed IANA TZif database. Gate 2 can supply a different ScheduleClock
/// on systems without zoneinfo, or point this one at its bundled timezone data.
pub struct SystemScheduleClock {
    roots: Vec<PathBuf>,
    zones: RwLock<HashMap<String, Arc<Zone>>>,
}

impl Default for SystemScheduleClock {
    fn default() -> Self {
        let system_dirs = [
            "/usr/share/zoneinfo",
            "/var/db/timezone/zoneinfo",
            "/usr/share/lib/zoneinfo",
        ];
        let roots = std::env::var_os("TZDIR")
            .map(PathBuf::from)
            .into_iter()
            .chain(
                cfg!(unix)
                    .then_some(system_dirs)
                    .into_iter()
                    .flatten()
                    .map(PathBuf::from),
            )
            .collect();
        Self {
            roots,
            zones: RwLock::default(),
        }
    }
}

impl SystemScheduleClock {
    pub fn from_zoneinfo_directory(root: impl Into<PathBuf>) -> Self {
        Self {
            roots: vec![root.into()],
            zones: RwLock::default(),
        }
    }

    fn load(&self, name: &str) -> Option<Arc<Zone>> {
        if name.len() > 200
            || name.split('/').any(|part| {
                part.is_empty()
                    || part == "."
                    || part == ".."
                    || !part.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'+')
                    })
            })
        {
            return None;
        }
        if let Some(zone) = self.zones.read().ok()?.get(name).cloned() {
            return Some(zone);
        }
        for root in &self.roots {
            let Some(path) = zone_path(root, name) else {
                continue;
            };
            let mut data = Vec::new();
            if File::open(path)
                .ok()
                .and_then(|file| file.take(1_048_577).read_to_end(&mut data).ok())
                .is_none()
                || data.len() > 1_048_576
            {
                continue;
            }
            if let Some(zone) = Zone::parse(&data).map(Arc::new) {
                let mut zones = self.zones.write().ok()?;
                return Some(zones.entry(name.to_owned()).or_insert(zone).clone());
            }
        }
        None
    }
}

impl ScheduleClock for SystemScheduleClock {
    fn offset_at(&self, zone: &str, at: OffsetDateTime) -> CoreResult<UtcOffset> {
        if matches!(zone, "UTC" | "Etc/UTC" | "GMT" | "Etc/GMT") || zone.starts_with(['+', '-']) {
            return FixedScheduleClock.offset_at(zone, at);
        }
        if let Some(data) = self.load(zone) {
            let seconds = data.offset_at(at).ok_or_else(|| {
                CoreError::invalid_argument(format!(
                    "Timezone rules unavailable for {zone} at {at}"
                ))
            })?;
            return UtcOffset::from_whole_seconds(seconds)
                .map_err(|_| CoreError::invalid_argument("Unsupported timezone offset"));
        }
        FixedScheduleClock.offset_at(zone, at)
    }
}

fn zone_path(root: &Path, name: &str) -> Option<PathBuf> {
    let root = root.canonicalize().ok()?;
    let file = root.join(name).canonicalize().ok()?;
    (file.starts_with(root) && file.is_file()).then_some(file)
}

struct Zone {
    transitions: Vec<i64>,
    types: Vec<u8>,
    offsets: Vec<i32>,
    future: Option<PosixZone>,
    has_future_rule: bool,
}

impl Zone {
    fn parse(data: &[u8]) -> Option<Self> {
        let first = Header::parse(data)?;
        let (header, block, width) = if first.version == 0 {
            (first, data.get(44..)?, 4)
        } else {
            let second = data.get((44 + first.block_len(4)?)..)?;
            (Header::parse(second)?, second.get(44..)?, 8)
        };
        let length = header.block_len(width)?;
        let body = block.get(..length)?;
        let at = header.transition_count.checked_mul(width)?;
        let transitions: Vec<_> = body
            .get(..at)?
            .chunks_exact(width)
            .map(|chunk| {
                if width == 8 {
                    i64::from_be_bytes(chunk.try_into().unwrap())
                } else {
                    i64::from(i32::from_be_bytes(chunk.try_into().unwrap()))
                }
            })
            .collect();
        if transitions.windows(2).any(|pair| pair[0] >= pair[1]) {
            return None;
        }
        let type_end = at.checked_add(header.transition_count)?;
        let types = body.get(at..type_end)?.to_vec();
        if types
            .iter()
            .any(|kind| usize::from(*kind) >= header.type_count)
        {
            return None;
        }
        let offsets = body
            .get(type_end..type_end + header.type_count * 6)?
            .chunks_exact(6)
            .map(|chunk| i32::from_be_bytes(chunk[..4].try_into().unwrap()))
            .collect();
        let rule = std::str::from_utf8(block.get(length..)?).ok()?.trim();
        let future = (!rule.is_empty()).then(|| PosixZone::parse(rule)).flatten();
        Some(Self {
            transitions,
            types,
            offsets,
            future,
            has_future_rule: !rule.is_empty(),
        })
    }

    fn offset_at(&self, at: OffsetDateTime) -> Option<i32> {
        let stamp = at.unix_timestamp();
        if self.transitions.last().is_none_or(|last| stamp > *last) && self.has_future_rule {
            return self.future.as_ref()?.offset_at(at);
        }
        let kind = self
            .transitions
            .partition_point(|transition| *transition <= stamp)
            .checked_sub(1)
            .map_or(0, |index| usize::from(self.types[index]));
        self.offsets.get(kind).copied()
    }
}

struct Header {
    version: u8,
    gmt_count: usize,
    standard_count: usize,
    leap_count: usize,
    transition_count: usize,
    type_count: usize,
    abbreviation_count: usize,
}

impl Header {
    fn parse(bytes: &[u8]) -> Option<Self> {
        if bytes.get(..4)? != b"TZif" {
            return None;
        }
        let version = *bytes.get(4)?;
        if !matches!(version, 0 | b'2' | b'3' | b'4') {
            return None;
        }
        let count = |index: usize| {
            let data: [u8; 4] = bytes.get(index..index + 4)?.try_into().ok()?;
            usize::try_from(u32::from_be_bytes(data))
                .ok()
                .filter(|count| *count <= 1_048_576)
        };
        let type_count = count(36)?;
        if !(1..=256).contains(&type_count) {
            return None;
        }
        Some(Self {
            version,
            gmt_count: count(20)?,
            standard_count: count(24)?,
            leap_count: count(28)?,
            transition_count: count(32)?,
            type_count,
            abbreviation_count: count(40)?,
        })
    }

    fn block_len(&self, width: usize) -> Option<usize> {
        self.transition_count
            .checked_mul(width + 1)?
            .checked_add(self.type_count * 6)?
            .checked_add(self.abbreviation_count)?
            .checked_add(self.leap_count.checked_mul(width + 4)?)?
            .checked_add(self.standard_count)?
            .checked_add(self.gmt_count)
    }
}

struct PosixZone {
    standard: i32,
    daylight: Option<(i32, Change, Change)>,
}
struct Change {
    day: RuleDay,
    time: i32,
    basis: u8,
}
enum RuleDay {
    Julian(u16),
    Ordinal(u16),
    Month(u8, u8, u8),
}

impl PosixZone {
    fn parse(rule: &str) -> Option<Self> {
        let (standard, rest) = offset(skip_name(rule)?)?;
        let standard = -standard;
        if rest.is_empty() {
            return Some(Self {
                standard,
                daylight: None,
            });
        }
        let (base, rules) = skip_name(rest)?.split_once(',')?;
        let daylight = if base.is_empty() {
            standard + 3600
        } else {
            let (offset, tail) = offset(base)?;
            if !tail.is_empty() {
                return None;
            }
            -offset
        };
        let (start, end) = rules.split_once(',')?;
        Some(Self {
            standard,
            daylight: Some((daylight, Change::parse(start)?, Change::parse(end)?)),
        })
    }

    fn offset_at(&self, at: OffsetDateTime) -> Option<i32> {
        let Some((daylight, start, end)) = &self.daylight else {
            return Some(self.standard);
        };
        // Close to January 1, use the standard local year to decide which rule pair applies.
        let year = at
            .checked_add(Duration::seconds(i64::from(self.standard)))?
            .year();
        let begin = start.instant(year, self.standard, self.standard)?;
        let end = end.instant(year, self.standard, *daylight)?;
        let summer = if begin < end {
            at >= begin && at < end
        } else {
            at >= begin || at < end
        };
        Some(if summer { *daylight } else { self.standard })
    }
}

impl Change {
    fn parse(rule: &str) -> Option<Self> {
        let (day, time) = rule.split_once('/').map_or((rule, "2"), |pair| pair);
        let (time, suffix) = offset(time)?;
        let basis = match suffix {
            "" | "w" => b'w',
            "s" => b's',
            "g" | "z" | "u" => b'u',
            _ => return None,
        };
        let day = if let Some(month) = day.strip_prefix('M') {
            let parts: Vec<u8> = month
                .split('.')
                .map(str::parse)
                .collect::<Result<_, _>>()
                .ok()?;
            let [month, week, weekday] = parts[..] else {
                return None;
            };
            if !(1..=12).contains(&month) || !(1..=5).contains(&week) || weekday > 6 {
                return None;
            }
            RuleDay::Month(month, week, weekday)
        } else if let Some(julian) = day.strip_prefix('J') {
            RuleDay::Julian(
                julian
                    .parse::<u16>()
                    .ok()
                    .filter(|day| (1..=365).contains(day))?,
            )
        } else {
            RuleDay::Ordinal(day.parse::<u16>().ok().filter(|day| *day <= 365)?)
        };
        Some(Self { day, time, basis })
    }

    fn instant(&self, year: i32, standard: i32, preceding: i32) -> Option<OffsetDateTime> {
        let date = match self.day {
            RuleDay::Julian(day) => Date::from_ordinal_date(
                year,
                day + u16::from(time::util::is_leap_year(year) && day >= 60),
            )
            .ok()?,
            RuleDay::Ordinal(day) => Date::from_calendar_date(year, Month::January, 1)
                .ok()?
                .checked_add(Duration::days(i64::from(day)))?,
            RuleDay::Month(month, week, weekday) => {
                let month = Month::try_from(month).ok()?;
                let first = Date::from_calendar_date(year, month, 1).ok()?;
                let delta = (7 + weekday - first.weekday().number_days_from_sunday()) % 7;
                let mut day = 1 + delta + (week - 1) * 7;
                if Date::from_calendar_date(year, month, day).is_err() {
                    day -= 7;
                }
                Date::from_calendar_date(year, month, day).ok()?
            }
        };
        let offset = match self.basis {
            b'u' => 0,
            b's' => standard,
            _ => preceding,
        };
        date.midnight()
            .assume_utc()
            .checked_add(Duration::seconds(i64::from(self.time - offset)))
    }
}

fn skip_name(value: &str) -> Option<&str> {
    if let Some(quoted) = value.strip_prefix('<') {
        let (name, tail) = quoted.split_once('>')?;
        return (!name.is_empty()).then_some(tail);
    }
    let length = value.bytes().take_while(u8::is_ascii_alphabetic).count();
    (length >= 3).then(|| &value[length..])
}

fn offset(value: &str) -> Option<(i32, &str)> {
    fn number(value: &str, max: i32) -> Option<(i32, &str)> {
        let length = value.bytes().take_while(u8::is_ascii_digit).count();
        let number = value[..length].parse::<i32>().ok()?;
        (number <= max).then_some((number, &value[length..]))
    }
    let (sign, value) = if let Some(rest) = value.strip_prefix('-') {
        (-1, rest)
    } else {
        (1, value.strip_prefix('+').unwrap_or(value))
    };
    let (hour, mut remaining) = number(value, 167)?;
    let mut seconds = hour * 3600;
    for multiplier in [60, 1] {
        if let Some(rest) = remaining.strip_prefix(':') {
            let (part, rest) = number(rest, 59)?;
            seconds += part * multiplier;
            remaining = rest;
        } else {
            break;
        }
    }
    Some((seconds * sign, remaining))
}
