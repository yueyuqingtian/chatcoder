import type { ScheduledTaskOut, ScheduledMissedPolicy, CronValidateOut } from "@chatcoder/shared";

export type FreqMode = "minute" | "interval" | "hourly" | "daily" | "weekly" | "monthly" | "custom";

export const FREQ_OPTS: Array<{ value: FreqMode; label: string }> = [
  { value: "minute", label: "每分钟" },
  { value: "interval", label: "按间隔" },
  { value: "hourly", label: "每小时" },
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
  { value: "monthly", label: "每月" },
  { value: "custom", label: "自定义" },
];

export const INTERVAL_OPTS = [2, 5, 10, 15, 20, 30, 45];
export const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
export const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

export const MISSED_OPTS: Array<{ value: ScheduledMissedPolicy; label: string; desc: string }> = [
  { value: "skip", label: "跳过", desc: "错过就不补，等下一个触发点" },
  { value: "run_once", label: "补跑一次", desc: "应用关闭期间错过的触发点，重启后补跑一次" },
];

export interface TaskForm {
  name: string;
  session_id: number | null;
  freq: FreqMode;
  intervalMinutes: number;
  minute: number;
  hour: number;
  weekdays: number[];
  monthDay: number;
  customCron: string;
  prompt: string;
  missed_policy: ScheduledMissedPolicy;
}

export const EMPTY_FORM: TaskForm = {
  name: "", session_id: null,
  freq: "daily", intervalMinutes: 15, minute: 0, hour: 9,
  weekdays: [1, 2, 3, 4, 5], monthDay: 1, customCron: "",
  prompt: "", missed_policy: "skip",
};

const pad2 = (n: number) => String(n).padStart(2, "0");

/** 可视化表单 → cron 表达式（与后端 cron 语义对齐：分 时 日 月 周） */
export function buildCron(f: TaskForm): string {
  switch (f.freq) {
    case "minute": return "* * * * *";
    case "interval": return `*/${f.intervalMinutes} * * * *`;
    case "hourly": return `${f.minute} * * * *`;
    case "daily": return `${f.minute} ${f.hour} * * *`;
    case "weekly": {
      const days = [...f.weekdays].sort((a, b) => a - b);
      return days.length ? `${f.minute} ${f.hour} * * ${days.join(",")}` : "";
    }
    case "monthly": return `${f.minute} ${f.hour} ${f.monthDay} * *`;
    case "custom": return f.customCron.trim();
  }
}

/** 展开周字段（支持单值/列表/区间，0-6） */
export function expandDow(dow: string): number[] | null {
  const out = new Set<number>();
  for (const seg of dow.split(",")) {
    const range = seg.match(/^(\d)-(\d)$/);
    if (range) {
      const a = parseInt(range[1], 10);
      const b = parseInt(range[2], 10);
      if (a > 6 || b > 6 || a > b) return null;
      for (let i = a; i <= b; i++) out.add(i);
    } else {
      const n = parseInt(seg, 10);
      if (Number.isNaN(n) || n < 0 || n > 6) return null;
      out.add(n);
    }
  }
  return [...out].sort((x, y) => x - y);
}

/** cron 表达式 → 可视化表单字段（尽力匹配；匹配不上则进入「自定义」模式） */
export function cronToForm(cron: string): Partial<TaskForm> {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return { freq: "custom", customCron: cron };
  const [mi, ho, dom, mon, dow] = parts;
  const num = (s: string): number | null => (/^\d{1,2}$/.test(s) ? parseInt(s, 10) : null);

  const step = mi.match(/^\*\/(\d{1,2})$/);
  if (step && ho === "*" && dom === "*" && mon === "*" && dow === "*") {
    return { freq: "interval", intervalMinutes: parseInt(step[1], 10) };
  }
  if (mi === "*" && ho === "*" && dom === "*" && mon === "*" && dow === "*") {
    return { freq: "minute" };
  }
  const m = num(mi);
  if (m != null && ho === "*" && dom === "*" && mon === "*" && dow === "*") {
    return { freq: "hourly", minute: m };
  }
  const h = num(ho);
  if (m != null && h != null && dom === "*" && mon === "*" && dow === "*") {
    return { freq: "daily", minute: m, hour: h };
  }
  if (m != null && h != null && dom === "*" && mon === "*" && /^[\d,\-]+$/.test(dow)) {
    const days = expandDow(dow);
    if (days && days.length) return { freq: "weekly", minute: m, hour: h, weekdays: days };
  }
  const d = num(dom);
  if (m != null && h != null && d != null && mon === "*" && dow === "*") {
    return { freq: "monthly", minute: m, hour: h, monthDay: d };
  }
  return { freq: "custom", customCron: cron };
}

/** cron → 人话描述（列表展示用；匹配不上时回落原始表达式） */
export function describeCron(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return cron;
  const [mi, ho, dom, mon, dow] = parts;
  const num = (s: string): number | null => (/^\d{1,2}$/.test(s) ? parseInt(s, 10) : null);

  const step = mi.match(/^\*\/(\d{1,2})$/);
  if (step && ho === "*" && dom === "*" && mon === "*" && dow === "*") return `每 ${step[1]} 分钟`;
  if (mi === "*" && ho === "*" && dom === "*" && mon === "*" && dow === "*") return "每分钟";
  const m = num(mi);
  if (m != null && ho === "*" && dom === "*" && mon === "*" && dow === "*") return `每小时第 ${m} 分`;
  const h = num(ho);
  if (m != null && h != null && dom === "*" && mon === "*" && dow === "*") return `每天 ${pad2(h)}:${pad2(m)}`;
  if (m != null && h != null && dom === "*" && mon === "*" && /^[\d,\-]+$/.test(dow)) {
    const days = expandDow(dow);
    // plan-20261213-2：模板和列表共享时间说明，避免重复显示“每周 周五”。
    if (days?.length) {
      const label = days.join(",") === "1,2,3,4,5" ? "工作日" : "每周" + days.map((x) => WEEKDAY_LABELS[x].slice(1)).join("、");
      return label + " " + pad2(h) + ":" + pad2(m);
    }
  }
  const d = num(dom);
  if (m != null && h != null && d != null && mon === "*" && dow === "*") return `每月 ${d} 日 ${pad2(h)}:${pad2(m)}`;
  return cron;
}

/** 相对时间（"3 分钟后" / "2 小时前"） */
export function relTime(iso: string | null, nowMs: number): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const diff = t - nowMs;
  const abs = Math.abs(diff);
  const min = Math.round(abs / 60000);
  let span: string;
  if (min < 1) span = `${Math.round(abs / 1000)} 秒`;
  else if (min < 60) span = `${min} 分钟`;
  else if (min < 60 * 24) span = `${Math.round(min / 60)} 小时`;
  else span = `${Math.round(min / (60 * 24))} 天`;
  return diff >= 0 ? `${span}后` : `${span}前`;
}

export function absTime(iso: string | null): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso;
  return new Date(t).toLocaleString();
}

const REVIEW_TEMPLATES = [

  { name: "Git 站会摘要", desc: "每周五总结这一周发生的事情。", cron: "0 13 * * 5", prompt: "总结本周 git 提交、模块变化与待跟进事项，生成站会摘要。" },
  { name: "CI 失败与不稳定测试报告", desc: "汇总近期 CI 失败和不稳定测试，并分析可能原因。", cron: "0 13 * * *", prompt: "汇总近期 CI 失败和不稳定测试，并分析可能原因。" },
  { name: "文档同步检查", desc: "检查 README、docs、配置说明和使用示例是否与当前代码一致。", cron: "0 13 * * 3", prompt: "检查 README、docs、配置说明和使用示例是否与当前代码一致，列出不一致处。" },
];
const CRON_TEMPLATES = [
  { name: "晨会动态", desc: "汇总上一个工作日以来的提交、模块变化与待跟进事项。", cron: "0 9 * * 1-5", prompt: "汇总上一个工作日以来的 git 提交、模块变化与待跟进事项。" },
  { name: "风险扫描", desc: "检查最近 24 小时的代码变更，报告有直接证据的高置信风险。", cron: "0 10 * * *", prompt: "检查最近 24 小时的代码变更，报告有直接证据的高置信风险。" },
  { name: "发布简报", desc: "整理本周已合并变更，生成团队版与用户版发布摘要。", cron: "0 16 * * 5", prompt: "整理本周已合并变更，生成团队版与用户版发布摘要。" },
  { name: "文档同步检查", desc: "对照近期实现变更，找出可能遗漏的文档更新。", cron: "0 15 * * 3", prompt: "对照近期实现变更，找出可能遗漏的文档更新。" },
];
export const templates = [
  { title: "检查与回顾", items: REVIEW_TEMPLATES },
  { title: "日常协作", items: CRON_TEMPLATES },
];

export type TaskInput = Pick<TaskForm, "name" | "prompt" | "missed_policy"> & { cron: string };
export type SessionChoice = { id: number; title: string | null; project_id?: number | null };
export type ScheduleDirectory = {items:ScheduledTaskOut[]; manualOnly:boolean};
/** The same read establishes list and dispatch metadata. Neither a row's enabled switch
 * nor an Electron profile or backend language proves that a scheduler is running. */
export function scheduleDirectory(wire:unknown):ScheduleDirectory{
  const object=(v:unknown):v is Record<string,unknown>=>typeof v==="object"&&v!==null&&!Array.isArray(v);
  const envelope=object(wire)?wire:null;
  const items=Array.isArray(wire)?wire:envelope?.items;
  if(!Array.isArray(items)||!items.every((t):t is ScheduledTaskOut=>object(t)&&
    Number.isSafeInteger(t.id)&&Number(t.id)>0&&Number.isSafeInteger(t.session_id)&&Number(t.session_id)>0&&
    typeof t.name==="string"&&typeof t.cron==="string"&&typeof t.prompt==="string"&&typeof t.enabled==="boolean"))
    throw new Error("无法核对任务列表");
  return {items,manualOnly:envelope?.automatic_dispatch==="unavailable"};
}

export type MissedStatus = "not_due" | "scheduled_slot" | "missed_skip" | "missed_once" | "disabled" | "invalid";
export type SchedulePreviewOwner = { taskId: number; sessionId: number };
type AutomaticReconciliation = {
  dueUtc: string | null;
  scenario: "none" | "normal_slot" | "skip_slot" | "one_catch_up";
  taskId: number;
  sessionId: number;
};
export type SchedulePreview = { runs:string[]; missed?:{status:MissedStatus;graceSeconds:300}; reconciliation?:AutomaticReconciliation };
const isRecord = (v:unknown):v is Record<string,unknown> => typeof v==="object"&&v!==null&&!Array.isArray(v);
const positiveSafeInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= Number.MAX_SAFE_INTEGER;
const normalizedCron = (v:string) => v.trim().replace(/\s+/g," ");

export function schedulePreview(wire:unknown, expectedCron:string, expectedOwner?:SchedulePreviewOwner):SchedulePreview{
  if(!isRecord(wire)||typeof wire.cron!=="string"||normalizedCron(wire.cron)!==normalizedCron(expectedCron)
      ||!Array.isArray(wire.next_runs)||!wire.next_runs.every((v):v is string=>typeof v==="string"&&Number.isFinite(Date.parse(v))))
    throw new Error("无法核对排程预览");
  const review=wire.automatic_reconciliation;
  let verifiedOwner:SchedulePreviewOwner|undefined;
  if(isRecord(review)){
    const hasTaskId=Object.hasOwn(review,"task_id");
    const hasSessionId=Object.hasOwn(review,"session_id");
    if(hasTaskId||hasSessionId){
      if(!hasTaskId||!hasSessionId||!positiveSafeInt(review.task_id)||!positiveSafeInt(review.session_id)||
          !expectedOwner||!positiveSafeInt(expectedOwner.taskId)||!positiveSafeInt(expectedOwner.sessionId)||
          review.task_id!==expectedOwner.taskId||review.session_id!==expectedOwner.sessionId){
        throw new Error("无法核对排程预览");
      }
      verifiedOwner={taskId:review.task_id,sessionId:review.session_id};
    }
  }
  const result:SchedulePreview={runs:wire.next_runs};
  const estimate=wire.missed_schedule;
  if(!isRecord(estimate)||estimate.advisory!==true||estimate.grace_seconds!==300)return result;
  switch(estimate.status){
    case "not_due": case "scheduled_slot": case "missed_skip": case "missed_once": case "disabled": case "invalid":
      result.missed={status:estimate.status,graceSeconds:300};
  }
  // This envelope proves only that the server classified one stored due instant for the matched task/session.
  // An old box without both safe integer IDs, a receipt without evidence, or a differently scoped payload never claims reconciled.
  if(verifiedOwner&&result.missed&&isRecord(review)&&review.version===1&&review.advisory===true&&review.action==="observe_only"
      &&review.authorization==="unavailable"&&review.claim_evidence==="unavailable"){
    const scenarios={not_due:"none",scheduled_slot:"normal_slot",missed_skip:"skip_slot",
      missed_once:"one_catch_up",disabled:"none",invalid:"none"} as const;
    const scenario=scenarios[result.missed.status],due=review.due_utc;
    const hasDue=typeof due==="string"&&/Z$/.test(due)&&Number.isFinite(Date.parse(due));
    const needsDue=result.missed.status!=="disabled"&&result.missed.status!=="invalid";
    if(review.scenario===scenario&&(needsDue?hasDue:due===null))
      result.reconciliation={dueUtc:hasDue?due:null,scenario,taskId:verifiedOwner.taskId,sessionId:verifiedOwner.sessionId};
  }
  return result;
}

/** Only the newest, still-visible click may render a preview or a read error. */
export function schedulePreviewGate(){
  let current:AbortController|undefined;
  function cancel(){
    const old=current;
    current=undefined;
    old?.abort();
  }
  function begin(){
    cancel();
    const owner=current=new AbortController();
    return {signal:owner.signal,valid:()=>current===owner&&!owner.signal.aborted};
  }
  return {begin,cancel};
}

export const missedEstimateText:Record<MissedStatus,string>={
  not_due:"尚未到达记录的排程时间。",
  scheduled_slot:"仍在记录的排程时间的宽限期内。",
  missed_skip:"已错过排程。按当前策略，此次应跳过。",
  missed_once:"已错过排程。按当前策略，此次符合补跑一次的条件，但不会在此补跑。",
  disabled:"任务配置已停用。",
  invalid:"排程记录缺失或无效，无法判断是否错过。",
};

export interface ScheduleHost {
  list(): Promise<unknown>;
  preview(id: number, count: number, signal: AbortSignal): Promise<unknown>;
  run(id: number): Promise<{ok: boolean}>;
  remove(id: number): Promise<{ok: boolean}>;
  update(id: number, patch: TaskInput | { enabled: boolean }): Promise<ScheduledTaskOut>;
  create(data: TaskInput & {session_id: number}): Promise<ScheduledTaskOut>;
  validate(cron: string): Promise<CronValidateOut>;
}

export type Seed = null | { name: string; prompt: string; cron: string };
export function editSchedule(edit: ScheduledTaskOut | null, seed: Seed, current: number | null): TaskForm {
  const source = edit ?? seed;
  return {
    ...EMPTY_FORM,
    weekdays: [...EMPTY_FORM.weekdays],
    session_id: edit?.session_id ?? current,
    name: source?.name ?? "", prompt: source?.prompt ?? "",
    missed_policy: edit?.missed_policy ?? "skip",
    ...(source ? cronToForm(source.cron) : {}),
  };
}

/** 旧请求晚到不能为新表达式放行。下一次时间为空也不允许创建。 */
export function taskInput(form: TaskForm, confirmed: string, result?: CronValidateOut): TaskInput | null {
  const cron = buildCron(form).trim();
  if (!form.name.trim() || !form.prompt.trim() || form.session_id == null || !cron || cron !== confirmed
      || !result?.valid || result.never_fires || !result.next_run_at) return null;
  return { name: form.name.trim(), prompt: form.prompt, missed_policy: form.missed_policy, cron };
}
