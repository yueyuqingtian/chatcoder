//! 用量统计：一遍读取建立历史热力图和区间分布；流水分页只取显示字段。
use crate::{input::Input, store::*};
use chrono::{Days, Local, NaiveDate, NaiveDateTime, TimeZone, Timelike};
use std::collections::{BTreeMap, BTreeSet};

const JOIN: &str = " FROM usage_records u LEFT JOIN models m ON m.id=u.model_id
 LEFT JOIN providers p ON p.id=m.provider_id ";
const PERIOD: &str = " WHERE u.created_at>=?1 AND u.created_at<?2 ";
const PROVIDER:&str=" AND (u.provider_name=?3 OR ((u.provider_name IS NULL OR u.provider_name='') AND
 u.model_id IN (SELECT m.id FROM models m JOIN providers p ON p.id=m.provider_id WHERE p.name=?3))) ";
// SQLite may build a transient index over the full model catalogue for the
// uncorrelated IN query. Keep that fast path for ordinary small catalogues;
// on large ones, resolve only missing history names by their primary keys.
const PROVIDER_BY_ID:&str=" AND (u.provider_name=?3 OR ((u.provider_name IS NULL OR u.provider_name='') AND
 EXISTS (SELECT 1 FROM models m JOIN providers p ON p.id=m.provider_id WHERE m.id=u.model_id AND p.name=?3))) ";
fn provider_predicate(c: &Connection, wanted: bool) -> Result<&'static str> {
    if !wanted {
        return Ok(" AND ?3 IS NULL ");
    }
    let large: bool = c
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM models LIMIT 1 OFFSET 256)
          OR EXISTS(SELECT 1 FROM providers LIMIT 1 OFFSET 256)",
        )?
        .query_row([], |r| r.get(0))?;
    Ok(if large { PROVIDER_BY_ID } else { PROVIDER })
}
struct Range {
    first: NaiveDate,
    last: NaiveDate,
    today: NaiveDate,
    lo: String,
    hi: String,
    provider: Option<String>,
}
fn midnight(day: NaiveDate) -> Result<String> {
    Local
        .from_local_datetime(&day.and_time(chrono::NaiveTime::MIN))
        .earliest()
        // The whole second sorts before its fractional forms in both SQLite bounds.
        .map(|d| d.naive_utc().format("%Y-%m-%d %H:%M:%S").to_string())
        .ok_or_else(|| fail(422, "找不到本地日期边界"))
}
fn parse_date(s: &str) -> Result<NaiveDate> {
    NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| fail(422, "日期须为 YYYY-MM-DD"))
}
impl Range {
    fn parse(i: &Input) -> Result<Self> {
        let today = Local::now().date_naive();
        let days = i.int("days")?.filter(|v| *v != 0).unwrap_or(30).max(1);
        let (mut first, mut last) =
            if let Some(start) = i.query.get("start").filter(|s| !s.is_empty()) {
                (
                    parse_date(start)?,
                    i.query
                        .get("end")
                        .filter(|v| !v.is_empty())
                        .map(|s| parse_date(s))
                        .transpose()?
                        .unwrap_or(today),
                )
            } else {
                (
                    today
                        .checked_sub_days(Days::new((days - 1) as u64))
                        .ok_or_else(|| fail(422, "日期跨度过大"))?,
                    today,
                )
            };
        if first > last {
            std::mem::swap(&mut first, &mut last)
        }
        let lo = midnight(first)?;
        let hi = midnight(last.succ_opt().ok_or_else(|| fail(422, "日期超出范围"))?)?;
        let provider = i
            .query
            .get("provider")
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        Ok(Self {
            first,
            last,
            today,
            lo,
            hi,
            provider,
        })
    }
}
// Fast path for the UTC width written by SQLite and SQLAlchemy. Leave offset
// timestamps, unusual fractions and leap seconds to the original chrono parser.
fn stored_stamp(raw: &[u8]) -> Option<NaiveDateTime> {
    if !matches!(raw.len(), 19 | 26)
        || raw[4] != b'-'
        || raw[7] != b'-'
        || raw[10] != b' '
        || raw[13] != b':'
        || raw[16] != b':'
    {
        return None;
    }
    // 前面限定了两种固定长度。成对读取，仍须逐字节为十进制并经 chrono 校验；
    // 非规范历史时间沿用 stamp 的 RFC3339 和兼容解析。
    let pair = |i: usize| -> Option<u32> {
        let a = raw[i].wrapping_sub(b'0');
        let b = raw[i + 1].wrapping_sub(b'0');
        if a < 10 && b < 10 {
            Some(u32::from(a * 10 + b))
        } else {
            None
        }
    };
    let micros = if raw.len() == 26 {
        if raw[19] != b'.' {
            return None;
        }
        pair(20)? * 10_000 + pair(22)? * 100 + pair(24)?
    } else {
        0
    };
    let day = NaiveDate::from_ymd_opt((pair(0)? * 100 + pair(2)?) as i32, pair(5)?, pair(8)?)?;
    day.and_hms_micro_opt(pair(11)?, pair(14)?, pair(17)?, micros)
}

// Only reuse an exact, unambiguous 24-hour local calendar interval inside one
// request. For transition days chrono still resolves each timestamp individually.
#[derive(Default)]
struct Calendar {
    seen: Option<NaiveDate>,
    last: Option<(NaiveDateTime, NaiveDateTime, NaiveDate, bool)>,
}
impl Calendar {
    fn at(&mut self, dt: NaiveDateTime) -> NaiveDate {
        if let Some((start, end, day, regular)) = self.last
            && dt >= start
            && dt < end
        {
            return if regular {
                day
            } else {
                dt.and_utc().with_timezone(&Local).date_naive()
            };
        }
        let day = dt.and_utc().with_timezone(&Local).date_naive();
        // Imports may arrive in arbitrary order. Only pay to resolve two local
        // midnights after seeing a repeated day; keep the previous fast interval
        // available for occasional edits back in time.
        if self.seen.replace(day) != Some(day) {
            return day;
        }
        let boundary = |d: NaiveDate| {
            Local
                .from_local_datetime(&d.and_time(chrono::NaiveTime::MIN))
                .single()
                .map(|v| v.naive_utc())
        };
        self.last = boundary(day)
            .zip(day.succ_opt().and_then(boundary))
            .map(|(start, end)| (start, end, day, end - start == chrono::Duration::days(1)));
        day
    }
}

fn stamp(text: &str) -> Option<NaiveDateTime> {
    if let Some(value) = stored_stamp(text.as_bytes()) {
        return Some(value);
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(text) {
        return Some(dt.naive_utc());
    }
    NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f")
        .ok()
        .or_else(|| text.parse().ok())
}
fn rate(tokens: i64, seconds: f64, minimum: i64) -> Option<f64> {
    if seconds <= 0.0 || tokens < minimum {
        return None;
    }
    format!("{:.1}", tokens as f64 / seconds).parse().ok()
}
#[derive(Default)]
struct Summary {
    observed: i64,
    ttft: i64,
    samples: i64,
    tokens: i64,
    duration: i64,
}
impl Summary {
    fn add(&mut self, first: Option<i64>, duration: Option<i64>, completion: i64) {
        if let Some(ms) = first {
            self.observed += 1;
            self.ttft += ms;
            if completion >= 100
                && let Some(elapsed) = duration.filter(|t| *t > 0)
            {
                self.samples += 1;
                self.tokens += completion;
                self.duration += elapsed
            }
        }
    }
    fn output(&self) -> V {
        let avg_ttft = (self.observed > 0).then(|| (self.ttft as f64 / self.observed as f64 * 10.0).round() / 10.0);
        json!({"avg_first_token_ms":avg_ttft,
    "avg_speed":rate(self.tokens,self.duration as f64/1000.0,100),"speed_calls":self.samples})
    }
}
#[derive(Default)]
struct Totals {
    prompt: i64,
    completion: i64,
    reasoning: i64,
    cached: i64,
    calls: i64,
}
impl Totals {
    fn add(&mut self, v: [i64; 4]) {
        self.prompt += v[0];
        self.completion += v[1];
        self.reasoning += v[2];
        self.cached += v[3];
        self.calls += 1;
    }
    fn total(&self) -> i64 {
        self.prompt + self.completion
    }
    fn output(&self) -> V {
        json!({"prompt":self.prompt,"completion":self.completion,"reasoning":self.reasoning,"cached":self.cached,
        "total":self.total(),"calls":self.calls})
    }
}
#[derive(Default)]
struct Group {
    first_id: i64,
    latest: Option<(NaiveDateTime, i64)>,
    model: String,
    provider: String,
    totals: Totals,
    days: BTreeMap<NaiveDate, i64>,
    hours: BTreeMap<u32, i64>,
}
impl Group {
    fn name(&self) -> String {
        if !self.provider.is_empty() {
            format!("{}/{}", self.provider, self.model)
        } else if self.model.is_empty() {
            "未知模型".to_string()
        } else {
            self.model.clone()
        }
    }
}
fn streak(history: &BTreeMap<NaiveDate, i64>, today: NaiveDate) -> (usize, usize) {
    let mut longest = 0;
    let mut count = 0;
    let mut prev = None;
    for (&day, &total) in history {
        if total <= 0 {
            continue;
        }
        count = if prev == day.pred_opt() { count + 1 } else { 1 };
        longest = longest.max(count);
        prev = Some(day);
    }
    let mut active = 0;
    let mut end = Some(today);
    if !history.contains_key(&today) || history[&today] <= 0 {
        end = today.pred_opt()
    }
    while let Some(day) = end.filter(|d| history.get(d).is_some_and(|t| *t > 0)) {
        active += 1;
        end = day.pred_opt();
    }
    (longest, active)
}
fn daily_rows(history: &BTreeMap<NaiveDate, i64>) -> Vec<V> {
    history
        .iter()
        .map(|(day, value)| json!({"date":day.to_string(),"tokens":value}))
        .collect()
}

// plan-20261216-native-qa：首页活动图只需全历史自然日总量。无筛选时不关联模型/供应商，
// 不读取名称、计费详情或速度字段；日期仍共用全量统计的时区与夏令时处理。
fn activity(c: &Connection, r: &Range) -> Result {
    let projection =
        "SELECT u.created_at,coalesce(u.prompt_tokens,0),coalesce(u.completion_tokens,0)";
    let sql = if r.provider.is_some() {
        format!("{projection} {JOIN} WHERE coalesce(nullif(u.provider_name,''),p.name,'')=?1")
    } else {
        format!("{projection} FROM usage_records u")
    };
    let mut stmt = c.prepare_cached(&sql)?;
    let mut data = if let Some(name) = r.provider.as_deref() {
        stmt.query([name])?
    } else {
        stmt.query([])?
    };
    let mut history = BTreeMap::<NaiveDate, i64>::new();
    let mut calendar = Calendar::default();
    while let Some(row) = data.next()? {
        let value = row
            .get_ref(0)?
            .as_str()
            .map_err(|_| fail(500, "历史记录时间格式异常"))?;
        let Some(instant) = stamp(value) else {
            continue;
        };
        let day = calendar.at(instant);
        *history.entry(day).or_default() += row.get::<_, i64>(1)? + row.get::<_, i64>(2)?;
    }
    let mut out = serde_json::Map::with_capacity(1);
    out.insert("daily_all".into(), V::Array(daily_rows(&history)));
    Ok(V::Object(out))
}

fn stats(c: &Connection, r: &Range) -> Result {
    let mut stmt=c.prepare_cached(&format!("SELECT u.id,u.created_at,u.model_id,
 coalesce(nullif(u.model_name,''),m.name,''),coalesce(nullif(u.provider_name,''),p.name,''),
 coalesce(u.prompt_tokens,0),coalesce(u.completion_tokens,0),coalesce(u.reasoning_tokens,0),coalesce(u.cached_tokens,0),
 u.first_token_ms,u.gen_ms {JOIN}"))?;
    let mut data = stmt.query([])?;
    let mut total = Totals::default();
    let mut summary = Summary::default();
    let mut providers = BTreeSet::new();
    let mut history: BTreeMap<NaiveDate, i64> = BTreeMap::new();
    let mut days: BTreeMap<NaiveDate, (i64, i64)> = BTreeMap::new();
    let mut hours = [(0i64, 0i64); 24];
    let mut groups: BTreeMap<String, Group> = BTreeMap::new();
    let mut model_ids: BTreeMap<i64, Group> = BTreeMap::new();
    let hourly = r.first == r.last;
    let mut calendar = Calendar::default();
    while let Some(row) = data.next()? {
        let source = row
            .get_ref(1)?
            .as_str()
            .map_err(|_| fail(500, "历史记录时间格式异常"))?;
        let Some(dt) = stamp(source) else { continue };
        let day = calendar.at(dt);
        let active = day >= r.first && day <= r.last;
        let provider = row
            .get_ref(4)?
            .as_str()
            .map_err(|_| fail(500, "历史记录名称格式异常"))?;
        if active && !provider.is_empty() && !providers.contains(provider) {
            providers.insert(provider.to_owned());
        }
        if r.provider.as_deref().is_some_and(|p| p != provider) {
            continue;
        }
        let tokens = row.get::<_, i64>(5)?;
        let output = row.get::<_, i64>(6)?;
        *history.entry(day).or_default() += tokens + output;
        if !active {
            continue;
        }
        let counts = [tokens, output, row.get(7)?, row.get(8)?];
        let tokens = tokens + output;
        total.add(counts);
        if source >= r.lo.as_str() && source < r.hi.as_str() {
            summary.add(row.get(9)?, row.get(10)?, counts[1]);
        }
        let id: i64 = row.get(0)?;
        let mid: Option<i64> = row.get(2)?;
        let model = row
            .get_ref(3)?
            .as_str()
            .map_err(|_| fail(500, "历史记录名称格式异常"))?;
        let model = if mid.is_none() && model.is_empty() {
            "未知模型"
        } else {
            model
        };
        // 有 id 时只在最终输出时创建字符串键；无 id 的旧记录仍按历史名称分组。
        let start = || Group {
            first_id: id,
            ..Default::default()
        };
        let group = match mid {
            Some(n) => model_ids.entry(n).or_insert_with(start),
            None => groups.entry(format!("name::{model}")).or_insert_with(start),
        };
        if group.latest.is_none_or(|last| (dt, id) >= last) {
            group.latest = Some((dt, id));
            if group.model != model {
                model.clone_into(&mut group.model)
            }
            if group.provider != provider {
                provider.clone_into(&mut group.provider)
            }
        }
        group.totals.add(counts);
        *group.days.entry(day).or_default() += tokens;
        let bucket = days.entry(day).or_default();
        bucket.0 += tokens;
        bucket.1 += 1;
        if hourly {
            let hour = dt.and_utc().with_timezone(&Local).hour();
            *group.hours.entry(hour).or_default() += tokens;
            let b = &mut hours[hour as usize];
            b.0 += tokens;
            b.1 += 1;
        }
    }
    let mut by_model = vec![];
    let mut daily_by_model = vec![];
    let mut hourly_by_model = vec![];
    // 最终仍按原字符串键顺序输出（例如 "10" 在 "2" 之前）。
    groups.extend(
        model_ids
            .into_iter()
            .map(|(id, value)| (id.to_string(), value)),
    );
    for (key, group) in groups {
        let name = group.name();
        let mut result = group.totals.output();
        result["key"] = json!(&key);
        result["model"] = json!(group.model);
        result["provider_name"] = json!(group.provider);
        result["display_name"] = json!(name);
        by_model.push((
            std::cmp::Reverse(group.totals.total()),
            group.first_id,
            result,
        ));
        for (day, n) in group.days {
            if n > 0 {
                daily_by_model
                    .push(json!({"date":day.to_string(),"key":key,"display_name":name,"tokens":n}))
            }
        }
        for (h, n) in group.hours {
            if n > 0 {
                hourly_by_model.push(json!({"hour":h,"key":key,"display_name":name,"tokens":n}))
            }
        }
    }
    by_model.sort_by_key(|v| (v.0, v.1));
    let by_model: Vec<_> = by_model.into_iter().map(|v| v.2).collect();
    let daily: Vec<_> = days
        .into_iter()
        .map(|(day, (tokens, calls))| json!({"date":day.to_string(),"tokens":tokens,"calls":calls}))
        .collect();
    let hourly: Vec<_> = hours
        .iter()
        .enumerate()
        .filter(|_| hourly)
        .map(|(h, (n, k))| json!({"hour":h,"tokens":n,"calls":k}))
        .collect();
    let daily_all = daily_rows(&history);
    let (longest, current) = streak(&history, r.today);
    let mut out = json!({"total":total.output(),"by_model":null,"daily":null,"daily_by_model":null,
  "hourly":null,"hourly_by_model":null,"range":{"start":r.first.to_string(),"end":r.last.to_string()},
  "daily_all":null,"peak_tokens":history.values().max().copied().unwrap_or(0),
  "streak_current":current,"streak_longest":longest,"providers":providers,"provider":r.provider,"perf":summary.output()});
    out["by_model"] = V::Array(by_model);
    out["daily"] = V::Array(daily);
    out["daily_by_model"] = V::Array(daily_by_model);
    out["hourly"] = V::Array(hourly);
    out["hourly_by_model"] = V::Array(hourly_by_model);
    out["daily_all"] = V::Array(daily_all);
    Ok(out)
}

// 在收窄的页内最多计算 100 条估算。查上一条记录和上个用户/工具事件使用复合索引，不回表取消息正文。
const PAGE: &str = r#"page AS MATERIALIZED (
 SELECT u.id,u.created_at,coalesce(nullif(u.provider_name,''),p.name,'') AS provider,
 coalesce(nullif(u.model_name,''),nullif(m.name,''),'未知模型') AS model,
 coalesce(u.credential_label,'') AS account,coalesce(u.credential_hint,'') AS account_hint,
 coalesce(u.prompt_tokens,0) AS prompt,coalesce(u.cached_tokens,0) AS cached,
 coalesce(u.completion_tokens,0) AS completion,coalesce(u.reasoning_tokens,0) AS reasoning,
 u.first_token_ms,u.gen_ms,u.session_id,u.turn_id,u.agent_id"#;
const STARTS: &str = r#")
 SELECT page.*,
 CASE WHEN first_token_ms IS NULL AND completion>=200 AND turn_id IS NOT NULL THEN
 (SELECT h.created_at FROM usage_records h WHERE h.session_id=page.session_id AND h.turn_id=page.turn_id AND h.agent_id IS page.agent_id
 AND h.id<page.id AND h.created_at IS NOT NULL ORDER BY h.id DESC LIMIT 1) END AS prior,
 CASE WHEN first_token_ms IS NULL AND completion>=200 AND turn_id IS NOT NULL THEN
 (SELECT max(m.created_at) FROM messages m WHERE m.session_id=page.session_id AND m.turn_id=page.turn_id
 AND m.msg_type IN ('tool_result','text') AND (m.msg_type='tool_result' OR m.sender_type='user')
 AND (m.sender_type='user' OR m.sender_id IS NULL OR page.agent_id IS NULL OR m.sender_id=page.agent_id)
 AND julianday(m.created_at)<julianday(page.created_at)) END AS input
 FROM page ORDER BY created_at DESC,id DESC"#;

fn records(c: &Connection, i: &Input, r: &Range) -> Result {
    let page = i.int("page")?.unwrap_or(1).max(1);
    let size = i
        .int("page_size")?
        .filter(|v| *v != 0)
        .unwrap_or(20)
        .clamp(1, 100);
    // The count does not display names. Resolve historical provider fallbacks only
    // when requested, and project display fields only after page IDs are selected.
    let predicate = provider_predicate(c, r.provider.is_some())?;
    let sql=format!("SELECT count(*),count(first_token_ms),sum(first_token_ms),
 count(*) FILTER(WHERE measured),sum(completion_tokens) FILTER(WHERE measured),sum(gen_ms) FILTER(WHERE measured)
 FROM (SELECT u.first_token_ms,u.completion_tokens,u.gen_ms,
 u.first_token_ms IS NOT NULL AND u.gen_ms>0 AND u.completion_tokens>=100 AS measured FROM usage_records u {PERIOD} {predicate})");
    let (count, summary) =
        c.prepare_cached(&sql)?
            .query_row(params![r.lo, r.hi, r.provider], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    Summary {
                        observed: row.get(1)?,
                        ttft: row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                        samples: row.get(3)?,
                        tokens: row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                        duration: row.get::<_, Option<i64>>(5)?.unwrap_or(0),
                    },
                ))
            })?;
    // The aggregate already proves when the page is empty. Reuse it only
    // inside Db::run's transaction: there is no second snapshot of the filter.
    let offset = (page - 1).saturating_mul(size);
    let mut items = if offset >= count && !c.is_autocommit() {
        Vec::new()
    } else {
        rows(
            c,
            &format!(
                "WITH ids AS MATERIALIZED (SELECT u.id FROM usage_records u {PERIOD} {predicate}
        ORDER BY u.created_at DESC,u.id DESC LIMIT ?4 OFFSET ?5), {PAGE} {JOIN}
        WHERE u.id IN (SELECT id FROM ids) {STARTS}"
            ),
            params![r.lo, r.hi, r.provider, size, offset],
        )?
    };
    for row in &mut items {
        let end = row["created_at"].as_str().and_then(stamp);
        let start = row["prior"]
            .as_str()
            .and_then(stamp)
            .max(row["input"].as_str().and_then(stamp));
        let est = end
            .zip(start)
            .and_then(|(a, b)| (a - b).num_microseconds())
            .filter(|n| *n > 0)
            .map(|n| n as f64 / 1_000_000.0);
        let tokens = row["completion"].as_i64().unwrap_or(0);
        let measured = row["gen_ms"].is_i64() && row["first_token_ms"].is_i64();
        let speed = if measured {
            rate(
                tokens,
                row["gen_ms"].as_i64().unwrap_or(0) as f64 / 1000.0,
                100,
            )
        } else {
            row["gen_ms"] = V::Null;
            row["first_token_ms"] = V::Null;
            est.and_then(|sec| rate(tokens, sec, 200))
        };
        row["speed"] = json!(speed);
        row["estimated"] = V::Bool(!measured && speed.is_some());
        row["est_ms"] = json!(est.map(|s| (s * 1000.0) as i64));
        row["time"] = json!(end.map(|dt| dt.format("%Y-%m-%dT%H:%M:%SZ").to_string()));
        let obj = row.as_object_mut().unwrap();
        for key in ["turn_id", "agent_id", "created_at", "prior", "input"] {
            obj.remove(key);
        }
    }
    let mut out = json!({"total":count,"page":page,"page_size":size,"pages":((count+size-1)/size).max(1),"provider":r.provider,
    "summary":summary.output(),"items":null});
    out["items"] = V::Array(items);
    Ok(out)
}
impl crate::usage_plugin::Reports for Connection {
    fn usage_activity(&self, input: &Input) -> Result { activity(self, &Range::parse(input)?) }
    fn usage_stats(&self, input: &Input) -> Result { stats(self, &Range::parse(input)?) }
    fn usage_records(&self, input: &Input) -> Result { records(self, input, &Range::parse(input)?) }
}

#[cfg(test)]
use crate::usage_plugin::handle;
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn activity_does_not_require_catalog_or_unused_columns() {
        let c = Connection::open_in_memory().unwrap();
        c.execute_batch("CREATE TABLE usage_records(created_at TEXT,prompt_tokens INTEGER,completion_tokens INTEGER);
          INSERT INTO usage_records VALUES ('2025-03-01 09:00:00',NULL,3),('2025-03-01 09:00:00',5,2);").unwrap();
        let request = Input {
            route: "/api/usage/stats",
            method: "GET".into(),
            ids: Default::default(),
            query: [("view".to_owned(), "activity".to_owned())].into(),
            body: V::Null,
        };
        let result = handle(&c, &request).unwrap();
        assert_eq!(result.as_object().unwrap().len(), 1);
        assert_eq!(result["daily_all"][0]["tokens"], 10);
    }
    #[test]
    fn provider_filter_switches_without_changing_history() {
        let c = Connection::open_in_memory().unwrap();
        assert_eq!(provider_predicate(&c, false).unwrap(), " AND ?3 IS NULL ");
        c.execute_batch(
            "CREATE TABLE models(id INTEGER PRIMARY KEY,provider_id INTEGER);
            CREATE TABLE providers(id INTEGER PRIMARY KEY,name TEXT);
            CREATE TABLE usage_records(id INTEGER PRIMARY KEY,model_id INTEGER,provider_name TEXT);
            INSERT INTO providers VALUES(1,'one'),(2,'two');
            WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<256)
            INSERT INTO models SELECT i,i FROM ids;
            INSERT INTO usage_records VALUES(1,1,NULL),(2,1,''),(3,2,'one'),(4,3,''),
                (5,999,''),(6,NULL,'one'),(7,1,'two'),(8,2,NULL);",
        )
        .unwrap();
        let matches = |fragment: &str| {
            let q = format!(
                "SELECT u.id FROM usage_records u WHERE ?1=1 AND ?2=1 {fragment} ORDER BY u.id"
            );
            c.prepare(&q)
                .unwrap()
                .query_map(params![1, 1, "one"], |row| row.get::<_, i64>(0))
                .unwrap()
                .collect::<rusqlite::Result<Vec<_>>>()
                .unwrap()
        };
        assert_eq!(provider_predicate(&c, true).unwrap(), PROVIDER);
        assert_eq!(matches(PROVIDER), vec![1, 2, 3, 6]);
        c.execute("INSERT INTO models VALUES(257,1)", []).unwrap();
        assert_eq!(provider_predicate(&c, true).unwrap(), PROVIDER_BY_ID);
        assert_eq!(matches(PROVIDER_BY_ID), matches(PROVIDER));
        c.execute_batch(
            "DELETE FROM models WHERE id=257;
            WITH RECURSIVE ids(i) AS (VALUES(3) UNION ALL SELECT i+1 FROM ids WHERE i<257)
            INSERT INTO providers SELECT i,'other' FROM ids;",
        )
        .unwrap();
        assert_eq!(provider_predicate(&c, true).unwrap(), PROVIDER_BY_ID);
        assert_eq!(matches(PROVIDER_BY_ID), matches(PROVIDER));
    }
    #[test]
    fn sqlite_stamp_and_local_day_match_chrono() {
        let mut cache = Calendar::default();
        for day in [
            "2024-02-29",
            "2026-03-08",
            "2026-11-01",
            "2026-03-29",
            "2026-10-25",
            "2026-12-31",
        ] {
            let start = parse_date(day).unwrap().and_time(chrono::NaiveTime::MIN);
            for i in -100..250 {
                let utc = start
                    + chrono::Duration::minutes(i * 13)
                    + chrono::Duration::microseconds(987654);
                let source = utc.format("%Y-%m-%d %H:%M:%S%.6f").to_string();
                assert_eq!(stamp(&source), Some(utc));
                assert_eq!(
                    cache.at(utc),
                    utc.and_utc().with_timezone(&Local).date_naive()
                );
                let whole = utc.format("%Y-%m-%d %H:%M:%S").to_string();
                assert_eq!(stamp(&whole), Some(utc.with_nanosecond(0).unwrap()));
            }
        }
        assert_eq!(
            stamp("2026-12-02T06:12:13+08:00"),
            stamp("2026-12-01 22:12:13.000000")
        );
        assert!(stamp("2026-xx-99 04:01:00.123456").is_none());
    }

    #[test]
    fn calendar_keeps_sparse_edits_exact() {
        let start = parse_date("2024-01-01")
            .unwrap()
            .and_time(chrono::NaiveTime::MIN);
        let mut sparse = Calendar::default();
        for i in 0..701 {
            let day = (i * 199) % 701;
            let time = start + chrono::Duration::days(day) + chrono::Duration::seconds(5);
            assert_eq!(
                sparse.at(time),
                time.and_utc().with_timezone(&Local).date_naive()
            );
            assert!(sparse.last.is_none());
        }
        for offset in [1, 2, 3, -10000, 4, 5, 300, 301, 302, -900, 303, 304, 305] {
            let time = start + chrono::Duration::hours(offset);
            assert_eq!(
                sparse.at(time),
                time.and_utc().with_timezone(&Local).date_naive()
            );
        }
    }

    #[test]
    fn duration_only_counts_long_output() {
        assert_eq!(rate(99, 4.0, 100), None);
        assert_eq!(rate(100, 4.0, 100), Some(25.0));
        assert_eq!(rate(200, 0.0, 200), None);
        assert_eq!(rate(200, 3.0, 200), Some(66.7));
    }
    #[test]
    fn today_and_yesterday() {
        let today = parse_date("2024-03-01").unwrap();
        let prev = today.pred_opt().unwrap();
        let mut history = BTreeMap::from([(prev, 1), (prev.pred_opt().unwrap(), 3)]);
        assert_eq!(streak(&history, today), (2, 2));
        history.insert(today, 50);
        assert_eq!(streak(&history, today), (3, 3));
    }
}

#[cfg(test)]
#[path = "usage_card_tests.rs"]
mod card_tests;

#[cfg(test)]
#[path = "usageedge_card_tests.rs"]
mod edge_tests;

#[cfg(test)]
#[path = "usage_midnight_tests.rs"]
mod midnight_tests;
