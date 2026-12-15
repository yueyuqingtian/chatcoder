/** plan-20261213-1：保留各入口的动效类名，导航与消息、输入区共享线稿。 */
import { IconGlyph } from "../icons";

type P = { size?: number; className?: string };

/* ── 左侧导航 ── */

/** 新任务：新建对话 */
export function IxNewChat({ size = 16, className }: P) {
  return <IconGlyph glyph="compose" name="newchat" size={size} className={className} />;
}
/** 搜索 */
export function IxSearch({ size = 16, className }: P) {
  return <IconGlyph glyph="search" name="search" size={size} className={className} />;
}
/** 自动化：定时任务 */
export function IxAutomation({ size = 16, className }: P) {
  return <IconGlyph glyph="schedule" name="auto" size={size} className={className} />;
}
/** 拓展：插件 / 技能 */
export function IxExtensions({ size = 16, className }: P) {
  return <IconGlyph glyph="appstoreAdd" name="ext" size={size} className={className} />;
}
/** 设置 */
export function IxSettings({ size = 16, className }: P) {
  return <IconGlyph glyph="setting" name="settings" size={size} className={className} />;
}

/* ── 消息操作 ── */

export function IxCopy({ size = 16, className }: P) {
  return <IconGlyph glyph="copy" name="copy" size={size} className={className} />;
}
export function IxRegenerate({ size = 16, className }: P) {
  return <IconGlyph glyph="reload" name="regen" size={size} className={className} />;
}
export function IxRollback({ size = 16, className }: P) {
  return <IconGlyph glyph="rollback" name="rollback" size={size} className={className} />;
}
export function IxThumbUp({ size = 16, className }: P) {
  return <IconGlyph glyph="like" name="up" size={size} className={className} />;
}
export function IxThumbDown({ size = 16, className }: P) {
  return <IconGlyph glyph="dislike" name="down" size={size} className={className} />;
}

/* ── 右侧面板标签 ── */

export function IxTasks({ size = 16, className }: P) {
  return <IconGlyph glyph="checkSquare" name="tasks" size={size} className={className} />;
}
/** 工作流 */
export function IxWorkflow({ size = 16, className }: P) {
  return <IconGlyph glyph="partition" name="workflow" size={size} className={className} />;
}
export function IxBrowser({ size = 16, className }: P) {
  return <IconGlyph glyph="global" name="browser" size={size} className={className} />;
}
export function IxTerminal({ size = 16, className }: P) {
  return <IconGlyph glyph="terminal" name="term" size={size} className={className} />;
}
export function IxFiles({ size = 16, className }: P) {
  return <IconGlyph glyph="folder" name="files" size={size} className={className} />;
}
export function IxBot({ size = 16, className }: P) {
  return <IconGlyph glyph="robot" name="bot" size={size} className={className} />;
}
export function IxBug({ size = 16, className }: P) {
  return <IconGlyph glyph="bug" name="bug" size={size} className={className} />;
}
