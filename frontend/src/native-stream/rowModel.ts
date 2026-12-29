import {GLYPHS} from "../../../client/src/components/iconkit/glyphs";
import { formatMessageTime,parseServerTime } from "../../../client/src/utils/time";
import type { MessageOut } from "@chatcoder/shared";
export function raw(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2) || ""; } catch { return ""; }
}
export function messageTime(msg: MessageOut, en: boolean) {
  if (!msg.created_at) return;
  const time = new Date(parseServerTime(msg.created_at));
  if (!Number.isFinite(time.getTime())) return;
  const locale = en ? "en" : "zh-CN";
  return { datetime: msg.created_at, label: time.toLocaleString(locale),
    short: en?time.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false }):formatMessageTime(time.getTime()) };
}
export const rowIcons={good:GLYPHS.like,bad:GLYPHS.dislike,undo:GLYPHS.rollback,retry:GLYPHS.reload};
