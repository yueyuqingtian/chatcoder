import {
    type AntigravityQuotaModelOut, type AntigravityQuotaModelWindowOut, type AntigravityQuotaOut,
    type ProviderCredentialOut,
  } from "../../api/client";
import { Tooltip } from "../ui";

/** 剩余低于该百分比视为紧张（剩余制：越低越危险） */
const WARN_REMAIN_PERCENT = 20;

/** 剩余低于该百分比视为危急，转错误色 */
const DANGER_REMAIN_PERCENT = 5;

/** 与服务端 30s 缓存同周期，切回已加载账号时在此窗口内复用内存快照实现瞬切 */
const CLIENT_CACHE_TTL_MS = 30_000;

type QuotaTone = "normal" | "warn" | "danger" | "unknown";

interface NormalizedWindow {
  id: string;
  label: string;
  fullLabel: string;
  percent: number | null;
  resetTime: string | null;
  spanSeconds: number;
}

interface NormalizedPool {
  key: string;
  name: string;
  isStandalone: boolean;
  windows: NormalizedWindow[];
  summaryHint: string;
  minPercent: number | null;
  modelCount: number;
}

interface MergedModelItem {
  key: string;
  pool: string;
  displayName: string;
  effortBadge: string;
  tokenType: string;
  percent: number | null;
  resetTime: string | null;
  rawIds: string[];
}

interface CacheEntry {
  data: AntigravityQuotaOut;
  fetchedAt: number;
}

/** 与后端 catalog.py 对齐的思考档位词（最长优先匹配，防止 extra-low 被 low 抢先截取） */
const EFFORT_WORDS: ReadonlyArray<readonly [string, string]> = [
  ["extra-high", "xhigh"],
  ["extra-low", "minimal"],
  ["xhigh", "xhigh"],
  ["minimal", "minimal"],
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"],
];

const EFFORT_LABEL: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function fmtPercent(v: number | null | undefined): string {
  if (v === null || v === undefined) return "--";
  const n = Number(v);
  if (!Number.isFinite(n)) return "--";
  const clamped = Math.min(100, Math.max(0, n));
  return Number.isInteger(clamped) ? `${clamped}%` : `${clamped.toFixed(1)}%`;
}

function clampPercent(v: number | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, n));
}

function remainTone(v: number | null | undefined): QuotaTone {
  if (v === null || v === undefined) return "unknown";
  const n = Number(v);
  if (!Number.isFinite(n)) return "unknown";
  if (n < DANGER_REMAIN_PERCENT) return "danger";
  return n < WARN_REMAIN_PERCENT ? "warn" : "normal";
}

function fmtResetTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  return `${t.getFullYear()}-${pad2(t.getMonth() + 1)}-${pad2(t.getDate())} ${pad2(t.getHours())}:${pad2(t.getMinutes())}`;
}

function fmtResetCountdown(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "";
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return "";
  const diff = target - nowMs;
  if (diff <= 0) return "即将重置";
  const totalMinutes = Math.ceil(diff / 60_000);
  if (totalMinutes < 1) return "不到 1 分钟后";
  if (totalMinutes < 60) return `${totalMinutes} 分钟后`;
  const totalHours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  if (totalHours < 24) return mins > 0 ? `${totalHours}小时${mins}分后` : `${totalHours}小时后`;
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days}天${hours}小时后` : `${days}天后`;
}

function normalizeWindowNames(rawName: string | undefined, windowKind?: string): {
  label: string;
  fullLabel: string;
  spanOrder: number;
} {
  const kind = (windowKind || "").toLowerCase();
  const raw = (rawName || "").trim();
  const low = raw.toLowerCase();

  if (kind === "5h" || low.includes("5 小时") || low.includes("five hour") || low.includes("5-hour") || low === "5h") {
    return { label: "5 小时", fullLabel: "5 小时限额", spanOrder: 5 * 3600 };
  }
  if (kind === "weekly" || low.includes("7 天") || low.includes("weekly")) {
    return { label: "7 天", fullLabel: "7 天周限额", spanOrder: 7 * 24 * 3600 };
  }
  const cleaned = raw.replace(/\s+Limit(\s+Remaining)?$/i, "").trim();
  return {
    label: cleaned || "额度窗口",
    fullLabel: raw || "额度窗口",
    spanOrder: Number.MAX_SAFE_INTEGER,
  };
}

/** plan-20261123-ux-fixes：主视图只展示 Gemini / Claude & GPT / Gemini 4 Argon 三个核心额度池，
 *  避免逐模型读数偏差或内部专用模型（如 orchestrator）把面板撑成数十张卡片。 */
const PRIMARY_POOL_RE = /^(gemini|claude\b.*|gemini\s*4\s*argon)$/i;

function isPrimaryPoolName(name: string): boolean {
  return PRIMARY_POOL_RE.test(String(name || "").trim());
}

function normalizeGroupPoolName(displayName: string | undefined): string {
  let name = String(displayName || "").trim();
  if (!name) return "配额分组";
  if (name.toLowerCase().endsWith(" models")) name = name.slice(0, -7).trim();
  return name.replace(/ and /g, " & ");
}

function cleanGroupDescription(desc: string | null | undefined): string {
  if (!desc) return "";
  return desc
    .replace(/^Models within this group:\s*/i, "")
    .split(/,\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(" · ");
}

function splitFamily(modelId: string): { familyId: string; effort: string } {
  const text = String(modelId || "");
  for (const [word, level] of EFFORT_WORDS) {
    const suffix = `-${word}`;
    if (text.endsWith(suffix) && text.length > suffix.length) {
      return { familyId: text.slice(0, -suffix.length), effort: level };
    }
  }
  return { familyId: text, effort: "" };
}

function stripEffortFromDisplay(name: string): string {
  return name
    .replace(/\s*\((Minimal|Low|Medium|High|Extra High|Extra Low|XHigh)\)$/i, "")
    .replace(/\s+(Minimal|Low|Medium|High|Extra High|Extra Low|XHigh)$/i, "")
    .trim();
}

function fallbackDisplayName(modelId: string): string {
  return modelId
    .split("-")
    .map((seg) => {
      const low = seg.toLowerCase();
      if (low === "gpt") return "GPT";
      if (low === "oss") return "OSS";
      if (/^\d+(\.\d+)?$/.test(seg)) return seg;
      return seg.charAt(0).toUpperCase() + seg.slice(1);
    })
    .join(" ");
}

function isAntigravityAccountCred(c: ProviderCredentialOut): boolean {
  const extra = c.extra && typeof c.extra === "object" ? (c.extra as Record<string, unknown>) : null;
  if (extra?.kind === "antigravity_account") return true;
  if (!c.has_api_key && (extra?.account_email || extra?.account_sub)) return true;
  return false;
}

function accountDisplayName(c: ProviderCredentialOut): string {
  const extra = c.extra && typeof c.extra === "object" ? (c.extra as Record<string, unknown>) : null;
  const email = typeof extra?.account_email === "string" ? extra.account_email.trim() : "";
  return email || c.label || `账号 #${c.id}`;
}

function ringStrokeColor(tone: QuotaTone): string {
  if (tone === "danger") return "var(--error)";
  if (tone === "warn") return "var(--warning)";
  if (tone === "unknown") return "var(--border-strong)";
  return "var(--info)";
}

/** 单个额度环形仪表：基于精确圆弧周长计算 strokeDashoffset，动画沿用全局 --dur-3 令牌 */
function QuotaRingGauge({
  percent,
  label,
  fullLabel,
  resetTime,
  nowMs,
}: {
  percent: number | null;
  label: string;
  fullLabel: string;
  resetTime: string | null;
  nowMs: number;
}) {
  const tone = remainTone(percent);
  const size = 64;
  const strokeWidth = 5.5;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const ratio = percent === null ? 0 : clampPercent(percent) / 100;
  const offset = circumference * (1 - ratio);
  const countdown = fmtResetCountdown(resetTime, nowMs);
  const exactReset = fmtResetTime(resetTime);
  const color = ringStrokeColor(tone);

  const ringNode = (
    <div className={`ag-quota-ring-wrap tone-${tone}`}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="color-mix(in oklab, var(--text-1) 8%, transparent)"
          strokeWidth={strokeWidth}
        />
        {percent !== null && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={offset}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
            className="ag-quota-ring-arc"
          />
        )}
      </svg>
      <span className="ag-quota-ring-num">{fmtPercent(percent)}</span>
    </div>
  );

  return (
    <div className={`ag-quota-ring-item tone-${tone}`}>
      <Tooltip content={`${fullLabel}：剩余 ${fmtPercent(percent)}${exactReset ? ` · 重置时刻 ${exactReset}` : ""}`}>
        {ringNode}
      </Tooltip>
      <span className="ag-quota-ring-label">{label}</span>
      {exactReset ? (
        <Tooltip content={`下次重置：${exactReset}`}>
          <span className="ag-quota-ring-reset">{countdown}重置</span>
        </Tooltip>
      ) : (
        <span className="ag-quota-ring-reset">{"\u00a0"}</span>
      )}
    </div>
  );
}

/** 合并同家族不同思考档位（如 Low/Med/High），读数一致时折叠为一张芯片 */
function mergeModelFamilies(
  models: AntigravityQuotaModelOut[],
  modelWindows: AntigravityQuotaModelWindowOut[],
): MergedModelItem[] {
  const winById = new Map<string, AntigravityQuotaModelWindowOut>();
  for (const w of modelWindows) {
    if (w.model_id) winById.set(w.model_id, w);
  }
  const tokenById = new Map<string, string>();
  for (const m of models) {
    if (m.model_id && m.token_type) tokenById.set(m.model_id, m.token_type);
  }

  // 汇总出统一输入清单（model_windows 优先，缺少时补全 models）
  const rawEntries: Array<{
    modelId: string;
    name: string;
    pool: string;
    percent: number | null;
    resetTime: string | null;
    tokenType: string;
  }> = [];
  const seenIds = new Set<string>();

  for (const w of modelWindows) {
    const id = w.model_id || "";
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    rawEntries.push({
      modelId: id,
      name: w.name || fallbackDisplayName(id),
      pool: w.pool || "未分组",
      percent: w.remaining_percent ?? null,
      resetTime: w.reset_time ?? null,
      tokenType: tokenById.get(id) || "",
    });
  }

  for (const m of models) {
    const id = m.model_id || "";
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const mw = winById.get(id);
    rawEntries.push({
      modelId: id,
      name: mw?.name || fallbackDisplayName(id),
      pool: mw?.pool || "未分组",
      percent: m.remaining_percent ?? null,
      resetTime: m.reset_time ?? null,
      tokenType: m.token_type || "",
    });
  }

  // 按 (pool + familyId) 分桶
  const grouped = new Map<string, typeof rawEntries>();
  for (const item of rawEntries) {
    const { familyId } = splitFamily(item.modelId);
    const key = `${item.pool}::${familyId}`;
    const bucket = grouped.get(key);
    if (bucket) bucket.push(item);
    else grouped.set(key, [item]);
  }

  const out: MergedModelItem[] = [];
  for (const [key, items] of grouped.entries()) {
    // 判断家族内所有变体的剩余读数是否基本一致（±0.5% 内）
    const firstPct = items[0].percent;
    const allConsistent = items.every((x) => {
      if (x.percent === null && firstPct === null) return true;
      if (x.percent === null || firstPct === null) return false;
      return Math.abs(x.percent - firstPct) <= 0.5;
    });

    if (items.length > 1 && allConsistent) {
      const efforts = items
        .map((x) => splitFamily(x.modelId).effort)
        .filter(Boolean);
      const effortText = efforts.length > 1
        ? `${efforts.length} 档`
        : efforts.length === 1
          ? (EFFORT_LABEL[efforts[0]] || efforts[0])
          : `${items.length} 变体`;
      const baseName = stripEffortFromDisplay(items[0].name) || items[0].name;
      out.push({
        key,
        pool: items[0].pool,
        displayName: baseName,
        effortBadge: effortText,
        tokenType: items.find((x) => x.tokenType)?.tokenType || "",
        percent: firstPct,
        resetTime: items.find((x) => x.resetTime)?.resetTime ?? null,
        rawIds: items.map((x) => x.modelId),
      });
    } else {
      for (const item of items) {
        out.push({
          key: `${key}::${item.modelId}`,
          pool: item.pool,
          displayName: item.name,
          effortBadge: "",
          tokenType: item.tokenType,
          percent: item.percent,
          resetTime: item.resetTime,
          rawIds: [item.modelId],
        });
      }
    }
  }
  return out;
}

export {
    CLIENT_CACHE_TTL_MS, QuotaRingGauge, accountDisplayName, cleanGroupDescription, fmtPercent, fmtResetCountdown,
    fmtResetTime, isAntigravityAccountCred, isPrimaryPoolName, mergeModelFamilies, normalizeGroupPoolName,
    normalizeWindowNames, remainTone,
  };
export type { CacheEntry, MergedModelItem, NormalizedPool, NormalizedWindow };
