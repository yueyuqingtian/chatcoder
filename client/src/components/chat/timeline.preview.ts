import type { MessageOut, OutlineAttachment, OutlineRef } from "../../api/client";
import type { TurnOut } from "@chatcoder/shared";
import { stripRefLines } from "../../utils/refLines";
import { msgText, type TimelineEntry } from "./timeline.shared";

export interface UserMessagePreview {
  text: string;
  attachments: OutlineAttachment[];
  refs: OutlineRef[];
}

/** 从单条用户消息提取纯净摘要、附件与引用（供 JumpDots 浮窗使用，plan-20261121-jumpdots-v2）。 */
export function userMessagePreview(msg: MessageOut): UserMessagePreview {
  const content = (msg.content ?? {}) as Record<string, unknown>;
  const rawRefs = Array.isArray(content.refs) ? content.refs : [];
  const refs: OutlineRef[] = [];
  for (const r of rawRefs) {
    if (!r || typeof r !== "object") continue;
    const rec = r as Record<string, unknown>;
    if (typeof rec.kind !== "string" || typeof rec.value !== "string") continue;
    refs.push({
      kind: rec.kind as OutlineRef["kind"],
      value: rec.value,
      label: String(rec.label || rec.value),
      ...(typeof rec.project_label === "string" && rec.project_label ? { project_label: rec.project_label } : {}),
    });
  }
  const rawAtts = Array.isArray(content.attachments) ? content.attachments : [];
  const attachments: OutlineAttachment[] = [];
  for (const a of rawAtts) {
    if (!a || typeof a !== "object") continue;
    const rec = a as Record<string, unknown>;
    const url = String(rec.url ?? "");
    const filename = String(rec.filename ?? "");
    if (!url && !filename) continue;
    attachments.push({
      file_id: String(rec.file_id ?? ""),
      filename,
      url,
      size: Number(rec.size ?? 0) || 0,
      mime_type: String(rec.mime_type ?? ""),
      type: String(rec.type ?? ""),
    });
  }
  const cleanText = stripRefLines(msgText(content), refs.length > 0).trim();
  const text = cleanText.length > 200 ? `${cleanText.slice(0, 200)}…` : cleanText;
  return { text, attachments, refs };
}

/** 获取 turn 的首条用户消息摘要（供兼容调用）。 */
export function turnPreview(turn: TimelineEntry & { kind: "turn" }): string {
  const user = turn.items.find((it) => it.kind === "user");
  if (!user || user.kind !== "user") return "";
  const { text, attachments } = userMessagePreview(user.msg);
  if (text) return text.length > 40 ? `${text.slice(0, 40)}…` : text;
  if (attachments.length > 0) {
    const names = attachments.map((a) => a.filename).filter(Boolean);
    const joined = `📎 ${names.join(", ")}`;
    return joined.length > 40 ? `${joined.slice(0, 40)}…` : joined;
  }
  return "";
}

/** plan-334-1661 S3：按 id 取 turn 行（O(1) 索引，替代热路径上的 `turns.find`）。
 *
 * ── 为什么 ──
 * TurnGroup 的两个 selector（WorkTimer 起止时间、本 turn 行状态）在**每个可见 turn** 上
 * 每帧各执行一次，内部 `s.turns.find(...)` 是 O(turns)；长会话（数百~上千 turn）时
 * 叠加为「每帧 × 可见 turn 数 × turns 长度」的纯 CPU 开销，直接与流式帧预算竞争。
 *
 * ── 实现 ──
 * 以 turns 数组**引用**为键缓存 id→turn 的 Map：store 走不可变更新，只有确实改过 turn 行
 * （新 turn / 状态流转等低频事件）才换数组引用 → 重建索引；流式 flush 不改 turns ⇒ 缓存命中。
 * 返回语义与 `find` 一致：取**首个**匹配（正常不存在重复 id）。
 */
const turnIndexCache = new WeakMap<readonly TurnOut[], Map<number, TurnOut>>();

export function getTurnById(
  turns: readonly TurnOut[] | undefined,
  turnId: number | null | undefined,
): TurnOut | undefined {
  if (!turns || turnId == null) return undefined;
  let map = turnIndexCache.get(turns);
  if (!map || map.size !== turns.length) {
    map = new Map<number, TurnOut>();
    for (const t of turns) if (!map.has(t.id)) map.set(t.id, t);
    turnIndexCache.set(turns, map);
  }
  return map.get(turnId);
}
