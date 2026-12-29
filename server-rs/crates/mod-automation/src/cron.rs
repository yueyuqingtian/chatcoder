//! 五段本地墙钟。所有范围先判界，再有限遍历；稀疏日期按天跳过，绝不逐分钟扫描多年。
use serde_json::{Value as V, json};
use chrono::{DateTime, Datelike, Local, SecondsFormat, TimeZone, Timelike, Utc};
use regex::Regex;
use std::{collections::BTreeSet, sync::LazyLock};
type Field = BTreeSet<u32>;
type Checked<T> = std::result::Result<T, String>;
const MONTHS: &[&str] = &[
    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
];
const DAYS: &[&str] = &["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
static DECIMAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\A\p{Nd}\z").unwrap());
// Bound only the added Unicode step form, at the legacy packaged Python decimal
// conversion default. The existing ASCII path keeps its overflow saturation.
const MAX_UNICODE_STEP_DIGITS: usize = 4_300;

fn is_decimal(c: char) -> bool {
    let mut encoded = [0; 4];
    DECIMAL.is_match(c.encode_utf8(&mut encoded))
}
fn decimal_digit(c: char) -> Option<usize> {
    if c.is_ascii() {
        return c.is_ascii_digit().then(|| usize::from(c as u8 - b'0'));
    }
    if !is_decimal(c) {
        return None;
    }
    // Nd alphabets are consecutive zero-to-nine ranges in the pinned Unicode
    // tables; adjacent alphabets share a run (e.g. 50 mathematical digits).
    // Bound the backwards lookup and reject an unrecognized longer run.
    let code = c as u32;
    for preceding in 0..64 {
        let prior = code.checked_sub(preceding + 1).and_then(char::from_u32);
        if !prior.is_some_and(is_decimal) {
            return Some((preceding % 10) as usize);
        }
    }
    None
}
fn endpoint(raw: &str) -> Option<u32> {
    if raw.is_ascii() {
        return (raw.len() <= 2 && raw.bytes().all(|b| b.is_ascii_digit()))
            .then(|| raw.parse().ok()).flatten();
    }
    let mut chars = raw.chars();
    let first = decimal_digit(chars.next()?)? as u32;
    match chars.next() {
        None => Some(first),
        Some(second) if chars.next().is_none() => Some(first * 10 + decimal_digit(second)? as u32),
        _ => None,
    }
}
fn step_value(raw: &str) -> Option<usize> {
    if raw.is_empty() {
        return None;
    }
    if raw.is_ascii() {
        return raw.bytes().all(|c| c.is_ascii_digit())
            .then(|| raw.parse().unwrap_or(usize::MAX));
    }
    if raw.len() > MAX_UNICODE_STEP_DIGITS * 4 {
        return None;
    }
    let mut value = 0usize;
    for (i, c) in raw.chars().enumerate() {
        if i >= MAX_UNICODE_STEP_DIGITS {
            return None;
        }
        value = value.saturating_mul(10).saturating_add(decimal_digit(c)?);
    }
    Some(value)
}
fn field(raw: &str, label: &str, lo: u32, hi: u32, names: &[&str]) -> Checked<Field> {
    let mut values = Field::new();
    let number = |v: &str| -> Checked<u32> {
        let s = v.to_ascii_lowercase();
        if let Some(index) = names.iter().position(|name| s.starts_with(name)) {
            return Ok(lo + index as u32);
        }
        if let Some(n) = endpoint(&s) {
            return Ok(n);
        }
        Err(format!("{label} 字段含非法值: '{s}'"))
    };
    for item in raw.split(',') {
        if item.is_empty() {
            return Err(format!("{label} 字段含空项: '{raw}'"));
        }
        let (part, step) = match item.rsplit_once('/') {
            Some((part, raw_step)) if !part.is_empty() => {
                if part.contains('/') && !item.is_ascii() {
                    return Err(format!("{label} 字段无法解析: '{item}'"));
                }
                match step_value(raw_step) {
                    Some(step) => (part, step),
                    // A malformed new Unicode suffix must not be silently
                    // swallowed by the existing month/weekday name prefixes.
                    None if !raw_step.is_ascii() => {
                        return Err(format!("{label} 步长字段含非法值: '{raw_step}'"));
                    }
                    None => (item, 1),
                }
            }
            _ => (item, 1),
        };
        if step == 0 {
            return Err(format!("{label} 步长必须为正整数: '{part}'"));
        }
        let (start, end) = if part == "*" {
            (lo, hi)
        } else if let Some((start, end)) = part.split_once('-') {
            if start.is_empty() || end.is_empty() || end.contains('-') {
                return Err(format!("{label} 字段无法解析: '{part}'"));
            }
            (number(start)?, number(end)?)
        } else {
            let x = number(part)?;
            (x, if step > 1 { hi } else { x })
        };
        if start < lo || end < lo || start > hi || end > hi {
            return Err(format!("{label} 字段越界 [{lo},{hi}]: '{part}'"));
        }
        if start > end {
            let top = if hi == 7 { 6 } else { hi };
            if start == 7 && hi == 7 {
                values.insert(0);
            }
            values.extend((start..=top).chain(lo..=end).step_by(step));
        } else {
            values.extend((start..=end).step_by(step));
        }
    }
    if hi == 7 && values.remove(&7) {
        values.insert(0);
    }
    Ok(values)
}
pub struct Spec {
    minutes: Field,
    hours: Field,
    days: Field,
    months: Field,
    week: Field,
    both: bool,
}
fn brief(field: &Field) -> Vec<u32> {
    field.iter().copied().take(8).collect()
}
impl Spec {
    pub fn parse(cron: &str) -> Checked<Self> {
        let parts = cron.split_whitespace().collect::<Vec<_>>();
        if parts.len() != 5 {
            return Err(format!(
                "cron 必须为 5 段（分 时 日 月 周），收到 {} 段: '{cron}'",
                parts.len()
            ));
        }
        Ok(Self {
            minutes: field(parts[0], "分钟", 0, 59, &[])?,
            hours: field(parts[1], "小时", 0, 23, &[])?,
            days: field(parts[2], "日", 1, 31, &[])?,
            months: field(parts[3], "月", 1, 12, MONTHS)?,
            week: field(parts[4], "周", 0, 7, DAYS)?,
            both: parts[2] != "*" && parts[4] != "*",
        })
    }
    pub fn next(&self, base: DateTime<Local>) -> Option<DateTime<Local>> {
        let mut day = base.date_naive();
        for _ in 0..(5 * 366) {
            let date = self.days.contains(&day.day());
            let dow = self.week.contains(&day.weekday().num_days_from_sunday());
            if self.months.contains(&day.month())
                && (if self.both { date || dow } else { date && dow })
            {
                for h in &self.hours {
                    for m in &self.minutes {
                        if day == base.date_naive() && (*h, *m) <= (base.hour(), base.minute()) {
                            continue;
                        }
                        if let Some(dt) = Local
                            .from_local_datetime(&day.and_hms_opt(*h, *m, 0)?)
                            .earliest()
                            && dt > base
                        {
                            return Some(dt);
                        }
                    }
                }
            }
            day = day.succ_opt()?;
        }
        None
    }
    pub fn utc(&self) -> Option<String> {
        self.next(Local::now()).map(|dt| {
            dt.with_timezone(&Utc)
                .to_rfc3339_opts(SecondsFormat::Secs, false)
        })
    }
    pub fn validate(cron: &str) -> V {
        match Self::parse(cron) {
            Err(error) => json!({"valid":false,"error":error}),
            Ok(spec) => {
                let next = spec
                    .next(Local::now())
                    .map(|d| d.to_rfc3339_opts(SecondsFormat::Secs, false));
                json!({"valid":true,"never_fires":next.is_none(),"next_run_at":next,
         "fields":{"minutes":brief(&spec.minutes),"hours":brief(&spec.hours),"days_of_month":brief(&spec.days),
          "months":brief(&spec.months),"days_of_week":brief(&spec.week)}})
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn wraps_within_bounds() {
        let s = Spec::parse("55-5/5 23-1 * dec-feb sat-mon").unwrap();
        assert_eq!(brief(&s.minutes), [0, 5, 55]);
        assert_eq!(brief(&s.hours), [0, 1, 23]);
        assert_eq!(brief(&s.months), [1, 2, 12]);
        assert_eq!(brief(&s.week), [0, 1, 6]);
        assert!(Spec::parse("60-1 0 * * *").is_err());
    }
    #[test]
    fn legacy_decimal_forms_match_ascii_without_rewriting_cron_fields() {
        let base=Spec::parse("0-10/5,42 9 * * mon").unwrap();
        for input in [
            "０-１０/５,４２ ９ * * mon",
            "٠-١٠/٥,٤٢ ٩ * * mon",
            "0-１٠/٥,4２ 9 * * mon",
            "𝟘-𝟙𝟘/𝟝,𝟜𝟚 𝟡 * * mon",
        ] {
            let other=Spec::parse(input).unwrap();
            assert_eq!(base.minutes,other.minutes);
            assert_eq!(base.hours,other.hours);
            assert_eq!(base.days,other.days);
            assert_eq!(base.months,other.months);
            assert_eq!(base.week,other.week);
            assert_eq!(base.both,other.both);
        }
        assert_eq!(Spec::validate("０-１０/５ ９ * * mon")["fields"]["minutes"],json!([0,5,10]));
    }
    #[test]
    fn decimal_support_keeps_bounds_and_rejects_non_decimal_numeric_forms() {
        for input in [
            "① 9 * * mon", "² 9 * * mon", "*/² 9 * * mon", "*/① 9 * * mon",
            "*/０ 9 * * mon", "*/٠ 9 * * mon", "*/0 9 * * mon",
            "００１ 9 * * mon", "৬০ 9 * * mon", "60 9 * * mon",
            "１,,２ 9 * * mon", "０－１０/５ ９ * * mon",
            "0 9 * * mon/²", "0 9 * jan/①/２ *",
        ] {
            assert!(Spec::parse(input).is_err(),"{input}");
        }
        assert_eq!(step_value(&"９".repeat(MAX_UNICODE_STEP_DIGITS)),Some(usize::MAX));
        assert_eq!(step_value(&"９".repeat(MAX_UNICODE_STEP_DIGITS+1)),None);
        assert_eq!(step_value(&"9".repeat(MAX_UNICODE_STEP_DIGITS+1)),Some(usize::MAX));
    }
    #[test]
    fn jumps_over_non_leap_years() {
        let start = Local
            .with_ymd_and_hms(2025, 1, 1, 12, 0, 0)
            .earliest()
            .unwrap();
        assert!(Spec::parse("0 0 30 feb *").unwrap().next(start).is_none());
        let dt = Spec::parse("0 8 29 feb *").unwrap().next(start).unwrap();
        assert_eq!(dt.date_naive().to_string(), "2028-02-29");
    }
}
