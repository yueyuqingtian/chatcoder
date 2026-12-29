/** 首页用量卡（plan-20261009-ui U2）：近一年活跃热力图，「会话 / Token」两个维度。
 *
 * 与「设置 → 使用统计」里的热力图同一视觉语言（同一套绿色分级 .usage-hm-0..4、同款悬停浮窗），
 * 区别是这里按卡片宽度等比铺满、Monday 起始、只做轻量概览。
 *  · 会话：按会话「创建日」统计（来自 store.sessions，无需额外请求）；
 *  · Token：请求每日合计，保持 53 周的原始几何，失败和空结果分开显示。 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../../frontend/src/core/plugins";
import { HomeActivity, type ActivityMetric } from "../../../../frontend/src/plugins/homeActivity";
import { heatAxis } from "../../../../frontend/src/design/heatAxis";
import { NHeatmap } from "naive-ui/es/heatmap";
import { NaiveHost } from "../ui/NaiveHost";
import { useCellTooltip } from "../ui/Tooltip";
import { GLYPHS, IconCalendar } from "../icons";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { useUiStore } from "../../store/ui";
import { parseUtc } from "../../utils/time";
import { Button, Segmented } from "../ui";
import { addDays, fmtTokens, toISO } from "../settings/usage/chartUtils";

const WEEKS = 53;

const entry = installGroup("workbench.home-activity", { overview: HomeActivity });
if (import.meta.hot) import.meta.hot.dispose(entry.dispose);
const native = typeof location !== "undefined" && new URLSearchParams(location.search).get("legacy") !== "1";


function prettyDate(key: string): string {
  const [y, m, d] = key.split("-").map(Number);
  return `${y} 年 ${m} 月 ${d} 日`;
}

export function UsageCard() {
  const en = useUiStore((s) => s.language === "en");
  useSyncExternalStore(entry.subscribe, entry.version, entry.version);
  const View = native && entry.get("overview");
  const [tab, setTab] = useState<ActivityMetric>("tokens");
  // plan-20261216-qa-onboarding：Token 页不必订阅和换算所有会话的时间戳。
  const sessions = useChatStore((s) => tab === "sessions" ? s.sessions : null);
  const [tokenMap, setTokenMap] = useState<Record<string, number> | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const tip = useCellTooltip();

  // 整个首页共享这一轮读取。切到会话维度不丢弃稍后抵达的结果，离开首页则取消。
  useEffect(() => {
    if (tokenMap || unavailable) return;
    const request = new AbortController();
    const read = native ? api.getHomeActivity(request.signal) : api.getUsageStats({ days: 371 }, request.signal);
    void read.then(({ daily_all }) => {
      if (request.signal.aborted) return;
      if (!Array.isArray(daily_all)) throw new Error("每日用量数据不可用");
      const m: Record<string, number> = Object.create(null);
      for (const point of daily_all) {
        if (typeof point?.date === "string" && Number.isFinite(point.tokens)) m[point.date] = point.tokens;
      }
      setTokenMap(m);
    }).catch(() => { if (!request.signal.aborted) setUnavailable(true); });
    return () => request.abort();
  }, [tokenMap, unavailable]);

  const sessionMap = useMemo(() => {
    const m: Record<string, number> = {};
    if (!sessions) return m;
    for (const s of sessions) {
      const ts = parseUtc(s.created_at) || parseUtc(s.last_activity_at);
      if (!ts) continue;
      const k = toISO(new Date(ts));
      m[k] = (m[k] ?? 0) + 1;
    }
    return m;
  }, [sessions]);

  /** 网格：53 列 × 7 行（周一起），列优先；月份标签落在每月首个出现的列 */
  const grid = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const todayKey = toISO(today);
    const lastMon = addDays(today, -((today.getDay() + 6) % 7));
    const firstMon = addDays(lastMon, -(WEEKS - 1) * 7);
    const cells: Array<{ key: string; timestamp: number; future: boolean }> = [];
    for (let c = 0; c < WEEKS; c++) {
      const mon = addDays(firstMon, c * 7);
      for (let r = 0; r < 7; r++) {
        const date = addDays(mon, r);
        const key = toISO(date);
        cells.push({ key, timestamp: date.getTime(), future: key > todayKey });
      }
    }
    return { cells, ...heatAxis(cells), todayKey };
  }, []);

  const series = tab === "sessions" ? sessionMap : tokenMap;
  const failed = tab === "tokens" && unavailable;
  const loading = tab === "tokens" && tokenMap === null && !failed;

  const stats = useMemo(() => {
    let activeDays = 0;
    let sum = 0;
    for (const c of grid.cells) {
      if (c.future) continue;
      const v = series?.[c.key] ?? 0;
      sum += v;
      if (v > 0) activeDays++;
    }
    // 连续活跃天数：从今天往回数（今天还没动静则从昨天起算，避免清晨显示 0）
    let streak = 0;
    let d = new Date();
    d.setHours(0, 0, 0, 0);
    if ((series?.[toISO(d)] ?? 0) === 0) d = addDays(d, -1);
    while ((series?.[toISO(d)] ?? 0) > 0 && streak < 400) { streak++; d = addDays(d, -1); }
    return { activeDays, sum, streak };
  }, [grid, series]);

  const data = useMemo(() => grid.cells.map(({ key, timestamp, future }) => ({
    timestamp, value: future ? null : series?.[key] ?? 0,
  })), [grid, series]);

  // plan-20261212-1：Naive UI 的 0 表示周一，关闭自带浮层和表头后，每列恰好对应一周。
  const chart = useMemo(() => View ? null : h(NHeatmap, {
    data, firstDayOfWeek: 0, tooltip: false,
    showMonthLabels: false, showWeekLabels: false, showColorIndicator: false,
    minimumColor: "var(--heat-empty)",
    activeColors: ["var(--heat-1)", "var(--heat-2)", "var(--heat-3)", "var(--heat-4)"],
  }), [data, View]);

  const sessionSummary = (n: number) => en ? n.toLocaleString() + (n === 1 ? " session" : " sessions") : n.toLocaleString() + " 个会话";
  const onOver = (event: Pick<PointerEvent, "pointerType" | "target">) => {
    const cell = (event.target as Element).closest("td");
    const row = cell?.parentElement;
    if (loading || failed || !cell || !(row instanceof HTMLTableRowElement) || event.pointerType === "touch") return tip.close();
    const index = cell.cellIndex * 7 + row.sectionRowIndex;
    const day = data[index];
    if (day?.value == null) return tip.close();
    const count = tab === "sessions" ? sessionSummary(day.value) : `${fmtTokens(day.value)} tokens`;
    tip.show(cell, `${en ? grid.cells[index].key : prettyDate(grid.cells[index].key)} · ${count}`);
  };

  const summary = failed ? (en ? "Usage unavailable" : "暂时无法读取用量") : loading ? (en ? "Counting…" : "统计中…") : tab === "sessions"
    ? sessionSummary(stats.sum) : `${fmtTokens(stats.sum)} tokens`;

  const hint = en
    ? tab === "tokens" ? "Daily usage appears after the first request." : "New sessions appear here."
    : tab === "tokens" ? "使用模型后，这里会记录每天的用量" : "新建会话后，这里会记录活跃日期";
  const caption = loading ? (en ? "Loading activity…" : "正在加载活动…") :
    (en ? stats.activeDays + (stats.activeDays === 1 ? " active day" : " active days") : `活跃 ${stats.activeDays} 天`) +
    (!stats.activeDays ? " · " + hint : "") +
    (stats.streak > 0 ? (en ? ` · ${stats.streak}-day streak` : ` · 连续 ${stats.streak} 天`) : "");
  const status = failed ? "error" : loading ? "loading" : stats.activeDays ? "ready" : "empty";
  const retry = () => setUnavailable(false);
  if (View) return <NaiveHost className="wb-pass" node={h(View, {
    view: {
      en, status, metric: tab, summary, caption, data,
      align: grid.align, months: grid.months, calendar: GLYPHS.calendar,
      select: setTab, retry, onOver, close: tip.close,
    },
  })} />;
  return (
    <section className="es-usage" aria-label={en ? "Activity over the past year" : "近一年活动"}
      data-activity={status}>
      <div className="es-usage-head">
        <div className="es-usage-summary">
          <IconCalendar size={16} />
          <span>{en ? "Past year" : "近一年"}</span>
          <strong aria-live="polite">{summary}</strong>
        </div>
        <Segmented
          size="sm" value={tab} onChange={setTab} aria-label={en ? "Usage metric" : "用量维度"}
          options={[{ value: "tokens", label: en ? "Tokens" : "Token" }, { value: "sessions", label: en ? "Sessions" : "会话" }]}
        />
      </div>
      <div className="es-heat-months" data-axis={grid.align} aria-hidden>
        {grid.months.map((mo) => (
          <span key={mo.month} data-month={mo.month} style={{ gridColumn: mo.col + 1 }}>{en ? mo.number : Number(mo.number) + "月"}</span>
        ))}
      </div>
      <NaiveHost className="es-heat" node={chart!} onPointerOver={onOver} onPointerLeave={tip.close}
        aria-busy={loading} aria-label={(en ? "Activity over the past year: " : "近一年活跃热力图，") + summary} role="img" />
      <div className="es-usage-foot">
        {failed ? <Button variant="secondary" size="sm" onClick={retry}>{en ? "Retry" : "重新加载"}</Button> : <span>{caption}</span>}
        <span className="es-legend" aria-hidden>{en ? "Less" : "少"}<i /><i /><i /><i /><i />{en ? "More" : "多"}</span>
      </div>
    </section>
  );
}
