/** S14 执行策略纯逻辑：统一前后端校验口径（FE-S14-001）、结构化错误解析与非原子删除三态回执。 */
import type { ExecPolicyRuleOut as Rule, ExecPolicyToolInfo as Tool, PermissionProfileOut as Profile } from "../../../client/src/api/client";
export type { Rule, Tool, Profile };

export type Decision = "allow" | "ask" | "deny";
export type RuleDelta = Pick<Rule, "command_pattern" | "tool_name" | "justification"> & { decision: Decision };
export type Replacement = RuleDelta & { expected: Rule };

export type RuleDraft = {
  type: "tool" | "command";
  pattern: string;
  tool: string;
  decision: Decision;
  why: string;
};

export interface PolicyErrorInfo {
  status: number | null;
  text: string;
  stale: boolean;
  fixable: boolean;
  unknown: boolean;
}

export interface DeleteBatchResult {
  deleted: number[];
  failedId: number | null;
  unknownId: number | null;
  notSent: number[];
  error: string;
}

const CONTROL_CHARS = /[\r\n\0]/;
const RESERVED_TOOL_PREFIX = "(tool)";

export const decisions: [Decision, string][] = [["ask", "需审批"], ["deny", "拒绝"], ["allow", "放行"]];

export function unicodeLength(value: string): number {
  return Array.from(value).length;
}

export function snapshot(row: Rule): Rule {
  if (!Number.isSafeInteger(row.id) || (row.session_id !== null && !Number.isSafeInteger(row.session_id))) {
    throw Error("无法确认权限规则的作用域，请刷新。");
  }
  return {
    id: row.id,
    session_id: row.session_id,
    command_pattern: row.command_pattern,
    decision: row.decision,
    justification: row.justification ?? null,
    tool_name: row.tool_name ?? null,
  };
}

export function payload(row: Rule, decision: string): Replacement {
  if (decision !== "ask" && decision !== "deny" && decision !== "allow") throw Error("未知的审批设置");
  return {
    expected: snapshot(row),
    command_pattern: row.command_pattern,
    tool_name: row.tool_name ?? null,
    decision,
    justification: row.justification ?? null,
  };
}

function cleanText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, 180);
}

function extractDetail(error: unknown): string {
  if (!error || typeof error !== "object") return "";
  const err = error as { message?: unknown; detail?: unknown };
  const msg = cleanText(err.message);
  const genericMsg = !msg || /^HTTP \d+:/i.test(msg) || /^\[[a-z0-9_]+\]$/i.test(msg);
  if (!genericMsg) return msg;
  const detail = err.detail;
  if (typeof detail === "string") return cleanText(detail);
  if (detail && typeof detail === "object") {
    const obj = detail as { message?: unknown; detail?: unknown };
    const innerMsg = cleanText(obj.message);
    if (innerMsg) return innerMsg;
    if (typeof obj.detail === "string") return cleanText(obj.detail);
    if (Array.isArray(obj.detail)) {
      const parts = obj.detail
        .map(item => (item && typeof item === "object" ? cleanText((item as { msg?: unknown; message?: unknown }).msg ?? (item as { message?: unknown }).message) : ""))
        .filter(Boolean);
      if (parts.length) return parts.slice(0, 2).join("；").slice(0, 180);
    }
  }
  return "";
}

export class PolicyReceiptError extends Error {
  readonly incomplete = true;
  constructor(message: string) {
    super(message);
    this.name = "PolicyReceiptError";
  }
}

export function policyErrorInfo(error: unknown): PolicyErrorInfo {
  if (error instanceof PolicyReceiptError) {
    return {
      status: 200,
      text: error.message,
      stale: true,
      fixable: false,
      unknown: true,
    };
  }
  const status = error && typeof error === "object" && "status" in error && typeof (error as { status: unknown }).status === "number"
    ? (error as { status: number }).status
    : null;
  const detail = extractDetail(error);
  if (status === 405 || status === 501) {
    return { status, text: "当前服务暂不支持原位编辑。请升级服务，不会删除后重建。", stale: true, fixable: false, unknown: false };
  }
  if (status === 409) {
    const suffix = detail && !detail.includes("冲突或不支持") ? `（${detail}）` : "";
    return { status, text: `规则已在其他位置发生变化或归属冲突${suffix}，请刷新核对后重新操作。`, stale: true, fixable: false, unknown: false };
  }
  if (status === 404) {
    return { status, text: "目标规则不存在或已被删除，请刷新核对后重新操作。", stale: true, fixable: false, unknown: false };
  }
  if (status === 400 || status === 422) {
    return {
      status,
      text: detail ? `规则未通过服务端校验：${detail}` : "规则格式或必填项未通过校验，请修正后重试。",
      stale: false,
      fixable: true,
      unknown: false,
    };
  }
  if (status !== null && status >= 500) {
    return { status, text: "服务端处理异常（结果未知），已停止后续操作，请刷新核对切勿盲目重试。", stale: true, fixable: false, unknown: true };
  }
  return { status, text: "操作未获服务端确认（结果未知），请先刷新核对，切勿盲目重试。", stale: true, fixable: false, unknown: true };
}

export function policyFailure(error: unknown): string {
  return policyErrorInfo(error).text;
}

const RULE_KEYS = ["id", "session_id", "command_pattern", "decision", "justification", "tool_name"] as const;

function validSessionId(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isSafeInteger(value));
}

function assertSavedRow(saved: Rule, expected: RuleDelta, expectedSessionId: number | null, expectedId?: number): Rule {
  const rec = saved && typeof saved === "object" ? saved as unknown as Record<string, unknown> : null;
  if (!rec || !RULE_KEYS.every(k => Object.hasOwn(rec, k)) || typeof rec.id !== "number" || !Number.isSafeInteger(rec.id) || rec.id <= 0) {
    throw new PolicyReceiptError("服务端回执不完整，保存结果未知；已保留草稿且不会自动重发，请刷新列表核对。");
  }
  if (!validSessionId(rec.session_id)) {
    throw new PolicyReceiptError("服务端回执作用域字段异常，保存结果未知；已保留草稿，请刷新核对。");
  }
  if (expectedId !== undefined && rec.id !== expectedId) {
    throw new PolicyReceiptError("规则编号回执不一致，保存结果未知；已保留草稿，请刷新核对。");
  }
  if (rec.session_id !== expectedSessionId || rec.command_pattern !== expected.command_pattern ||
    rec.decision !== expected.decision || (rec.tool_name ?? null) !== (expected.tool_name ?? null) ||
    (rec.justification ?? null) !== (expected.justification ?? null)) {
    throw new PolicyReceiptError("服务端回传规则内容与提交不符，保存结果未知；已保留草稿，请刷新核对。");
  }
  return saved;
}

/** FE-S14-SCOPE-READBACK-001：GET 回读必须逐项核对完整六字段（含 session_id 的 null/整数精确一致）。 */
export function ruleMatchesReceipt(found: Rule | undefined, saved: Rule): boolean {
  if (!found || typeof found !== "object") return false;
  const row = found as unknown as Record<string, unknown>;
  if (!RULE_KEYS.every(k => Object.hasOwn(row, k))) return false;
  if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || row.id !== saved.id) return false;
  if (!validSessionId(row.session_id) || row.session_id !== saved.session_id) return false;
  if (row.command_pattern !== saved.command_pattern) return false;
  if (row.decision !== saved.decision) return false;
  if (row.justification !== null && typeof row.justification !== "string") return false;
  if ((row.justification ?? null) !== (saved.justification ?? null)) return false;
  if (row.tool_name !== null && typeof row.tool_name !== "string") return false;
  if ((row.tool_name ?? null) !== (saved.tool_name ?? null)) return false;
  return true;
}

export async function createRule(add: (body: RuleDelta) => Promise<Rule>, delta: RuleDelta): Promise<Rule> {
  const saved = await add(delta);
  return assertSavedRow(saved, delta, null);
}

export async function replaceRule(
  change: (id: number, body: Replacement) => Promise<Rule>,
  original: Rule,
  delta: RuleDelta,
): Promise<Rule> {
  const body = payload(original, delta.decision);
  body.command_pattern = delta.command_pattern;
  body.tool_name = delta.tool_name;
  body.justification = delta.justification;
  const saved = await change(original.id, body);
  return assertSavedRow(saved, delta, original.session_id, original.id);
}

export async function limitedBatch<T>(
  values: Iterable<T>,
  run: (row: T) => Promise<unknown>,
  alive: () => boolean = () => true,
) {
  const list = Array.from(values);
  let completed = 0;
  for (let i = 0; i < list.length; i++) {
    if (!alive()) return { completed, notSent: list.length - i, unknown: false, error: "已停止尚未发送的修改。" };
    try {
      await run(list[i]);
      completed++;
    } catch (reason) {
      const info = policyErrorInfo(reason);
      return { completed, notSent: list.length - i - 1, unknown: info.unknown, error: info.text };
    }
  }
  return { completed, notSent: 0, unknown: false, error: "" };
}

/** 非原子主键删除：按顺序逐项删除，遇首个失败或未知结果即停止，不发未确认字段，不自动重试。 */
export async function limitedDeleteBatch(
  rows: readonly Pick<Rule, "id">[],
  remove: (id: number) => Promise<{ ok: boolean }>,
  alive: () => boolean = () => true,
): Promise<DeleteBatchResult> {
  const deleted: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const id = rows[i].id;
    if (!alive()) {
      return { deleted, failedId: null, unknownId: null, notSent: rows.slice(i).map(r => r.id), error: "已停止尚未发送的删除。" };
    }
    try {
      const res = await remove(id);
      if (res?.ok !== true) {
        return {
          deleted,
          failedId: id,
          unknownId: null,
          notSent: rows.slice(i + 1).map(r => r.id),
          error: "删除未获确认，已停止后续删除并回读核对。",
        };
      }
      deleted.push(id);
    } catch (reason) {
      const info = policyErrorInfo(reason);
      return {
        deleted,
        failedId: info.unknown ? null : id,
        unknownId: info.unknown ? id : null,
        notSent: rows.slice(i + 1).map(r => r.id),
        error: info.text,
      };
    }
  }
  return { deleted, failedId: null, unknownId: null, notSent: [], error: "" };
}

export function profileBody(value: Profile) {
  return {
    name: value.name.trim(),
    display_name: value.display_name.trim(),
    kind: value.kind,
    description: value.description.trim(),
    hint: value.hint.trim(),
    tools: [...new Set(value.tools)],
  };
}

export function toolChoices(tools: Tool[], selected: string[], query: string, group: string, only: boolean) {
  const chosen = new Set(selected);
  const q = query.trim().toLowerCase();
  return tools.filter(item =>
    (!only || chosen.has(item.name)) &&
    (group === "all" || group === (item.group || "core")) &&
    (!q || (item.name + " " + (item.description || "")).toLowerCase().includes(q)),
  );
}

export interface PolicyHost {
  rules(signal: AbortSignal): Promise<Rule[]>;
  tools(signal: AbortSignal): Promise<Tool[]>;
  add(change: RuleDelta): Promise<Rule>;
  update(id: number, body: Replacement): Promise<Rule>;
  remove(id: number): Promise<{ ok: boolean }>;
  profiles(signal: AbortSignal): Promise<Profile[]>;
  upsert(profile: Omit<Profile, "builtin">): Promise<Profile>;
  drop(name: string): Promise<{ ok: boolean }>;
}

export function editRule(row?: Rule): RuleDraft {
  const isTool = Boolean(row?.tool_name);
  return {
    type: isTool ? "tool" : "command",
    pattern: isTool ? "" : (row?.command_pattern ?? ""),
    tool: row?.tool_name ?? "",
    decision: decisions.find(d => d[0] === row?.decision)?.[0] ?? "ask",
    why: row?.justification ?? "",
  };
}

/** 创建与编辑统一采用 B2z 严格契约校验，前端提前阻断无效格式并给出可读原因。 */
export function validateRuleDraft(draft: RuleDraft): { ok: true; value: RuleDelta } | { ok: false; reason: string } {
  if (draft.decision !== "allow" && draft.decision !== "deny" && draft.decision !== "ask") {
    return { ok: false, reason: "请选择有效的审批决策（需审批 / 拒绝 / 放行）。" };
  }
  if (CONTROL_CHARS.test(draft.why)) {
    return { ok: false, reason: "理由说明不可包含换行或控制字符。" };
  }
  const why = draft.why.trim();
  if (unicodeLength(why) > 300) {
    return { ok: false, reason: "理由说明最多 300 个字符。" };
  }
  if (draft.type === "tool") {
    const tool = draft.tool;
    if (!tool) return { ok: false, reason: "请选择目标工具。" };
    if (tool !== tool.trim() || CONTROL_CHARS.test(tool)) {
      return { ok: false, reason: "工具名称首尾不可留空白，且不可含换行或控制字符。" };
    }
    if (unicodeLength(tool) > 60) {
      return { ok: false, reason: "工具名称最多 60 个字符。" };
    }
    const pattern = RESERVED_TOOL_PREFIX + tool;
    if (unicodeLength(pattern) > 200) {
      return { ok: false, reason: "规则模式超出 200 个字符上限。" };
    }
    return { ok: true, value: { command_pattern: pattern, decision: draft.decision, justification: why || null, tool_name: tool } };
  }
  if (CONTROL_CHARS.test(draft.pattern)) {
    return { ok: false, reason: "命令前缀不可包含换行或控制字符。" };
  }
  const pattern = draft.pattern.trim();
  if (!pattern) return { ok: false, reason: "请输入命令前缀（不可为空或纯空白）。" };
  if (pattern.startsWith(RESERVED_TOOL_PREFIX)) {
    return { ok: false, reason: "命令前缀不可使用保留前缀 (tool)，配置工具规则请切换至「工具」。" };
  }
  if (unicodeLength(pattern) > 200) {
    return { ok: false, reason: "命令前缀最多 200 个字符。" };
  }
  return { ok: true, value: { command_pattern: pattern, decision: draft.decision, justification: why || null, tool_name: null } };
}

export function fields(draft: RuleDraft): RuleDelta | undefined {
  const checked = validateRuleDraft(draft);
  return checked.ok ? checked.value : undefined;
}
