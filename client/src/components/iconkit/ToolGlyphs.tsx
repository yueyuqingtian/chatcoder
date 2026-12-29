/** plan-20261213-2：工具行与工作台使用同一组线稿，执行状态由固定图标槽和文字表示。 */
import type { ComponentProps } from "react";
import { IconGlyph } from "../icons";
import { normalizeToolName } from "../chat/toolLabels";

// plan-630-2590：聚合操作、具体调用和不同的浏览器操作应能从轮廓区分。
const glyphs = {
  read: "fileText", write: "edit", patch: "diff", list: "folderOpen", grep: "inspect",
  term: "terminal", web: "global", search: "search", git: "branches", agent: "robot",
  ask: "message", collect: "stack", ci: "experiment", memory: "brain", image: "picture",
  todo: "listChecks", question: "questionCircle", mcp: "api", think: "bulb", other: "tool",
  script: "code", readtext: "read", snapshot: "window", click: "pointer", type: "textCursor",
  key: "keyboard", scroll: "scroll", wait: "clockCircle", clipboard: "profile",
  download: "download", batch: "block", recipe: "partition", tabs: "tabs", logs: "unorderedList",
  cluster: "appstore",
} satisfies Record<string, ComponentProps<typeof IconGlyph>["glyph"]>;
type K = keyof typeof glyphs;

const TOOL_KEY: Record<string, K> = {
  fs_read: "read", fs_write: "write", editor_apply_diff: "patch", fs_list: "list", fs_grep: "grep",
  terminal_exec: "term", web_fetch: "web", web_search: "search", codebase_search: "search",
  git_diff: "git", git_root: "git", spawn_subagent: "agent", ask_subagent: "agent",
  collect_results: "collect", ci_run: "ci", memory_search: "memory", view_image: "image",
  todo_write: "todo", ask_user_question: "question", mcp: "mcp", thinking: "think",
  // plan-20261015-browser-agent：截图类工具用图片图形（plan-630-2590 起其余浏览器工具改为逐项登记，见下）
  browser_screenshot: "image", desktop_screenshot: "image",
  // plan-20261017-ux-overhaul：补齐此前落到「other」工具图标的常用工具
  multi_file_edit: "patch", apply_patch: "patch", read_file_range: "read", read_attachment: "read", read_session_context: "read",
  symbol_search: "search", outline: "list", shell_exec: "term", terminal_bg_status: "term", terminal_bg_kill: "term", bg_command_done: "term", bg_command_stopped: "term",
  // plan-549-2281：功能地图查询与符号索引导入——此前落到 other 工具图标，与「检索类工具」语义不符
  feature_lookup: "search", symbol_index_enable: "list",
  // plan-20261021-subq-row：子会话提问用对话气泡
  subsession_question: "ask",
  // plan-20261022-release-ci：子会话汇报 / 结论与子会话工具
  subsession_report: "ask", subsession_result: "collect",
  create_subsession: "agent", send_to_subsession: "ask", get_subsession_progress: "collect",
  interrupt_subsession: "agent", message_main: "ask", message_peer: "ask",
  // plan-549-2281：子代理提问 / 进度上报 / 结束（伪工具名，见 timeline.subagentNoticeItem）
  subagent_question: "ask", subagent_report: "ask", subagent_completion: "collect",
  git: "git", memory_write: "memory", skill_view: "read", compaction_index: "memory", compaction_view: "memory",
  goal_complete: "todo", cancel_subagent: "agent", subagent_inspect: "agent",
  send_to_subagent: "agent", resume_subagent: "agent", report_to_leader: "agent",
  plan_workflow: "todo", start_workflow: "todo", workflow_status: "todo", resume_workflow: "todo",
  cancel_workflow: "todo", amend_workflow: "todo", decide_workflow: "todo", request_write_scope: "write",
  // plan-630-2590：浏览器 / 桌面操控工具逐项登记。
  // 此前 browser_* 被前缀一刀切成「地球」、desktop_* 全部落到「工具」，于是「执行页面脚本」与
  // 「读取网页正文」共用同一张图，桌面的点击 / 输入 / 读界面也无从区分——工具行的图标因此不再传递信息。
  // 页面侧与桌面侧同义动作允许共用字形（点击 / 输入 / 按键 / 滚动 / 批量 / 经验），
  // 但执行脚本、读正文、读结构、截图四类必须各自可辨。
  browser_navigate: "web", browser_tabs: "tabs", browser_snapshot: "snapshot", browser_get_text: "readtext",
  browser_click: "click", browser_type: "type", browser_press: "key", browser_scroll: "scroll",
  browser_hover: "click", browser_drag: "click", browser_fill: "type", browser_clipboard: "clipboard",
  browser_wait: "wait", browser_evaluate: "script", browser_logs: "logs", browser_batch: "batch",
  browser_downloads: "download", browser_recipe: "recipe",
  desktop_click: "click", desktop_type: "type", desktop_keys: "key", desktop_scroll: "scroll",
  desktop_batch: "batch", desktop_snapshot: "snapshot", desktop_recipe: "recipe",
  desktop_hit: "search", desktop_find_text: "search", desktop_windows: "list", desktop_apps: "tabs",
  desktop_focus: "click",
  // plan-630-2590 返工：消息流「操作」聚合行的专属字形（ToolTree 的 ClusterGlyph 直接传 "cluster"）。
  // 不登记会落到 other 的工具，与「未知工具」撞图。
  cluster: "cluster",
};

export function toolGlyphKey(raw: string): K {
  const tool = normalizeToolName(raw);
  // plan-630-2590：逐项登记必须优先于前缀兜底——原来的 browser_ 兜底会盖住具体工具，
  // 让「执行脚本」和「读正文」拿到同一个字形，等于图标不再区分动作性质。
  if (TOOL_KEY[tool]) return TOOL_KEY[tool];
  if (tool.startsWith("mcp")) return "mcp";
  if (tool.startsWith("db_")) return "collect";
  // 未登记的新浏览器 / 桌面工具：网页类退回地球、其余退回工具；
  // 误标成「联网」或「未知」都好过误标成「执行脚本」或「读取」。
  if (tool.startsWith("browser_")) return "web";
  return "other";
}

export function toolGlyphName(key:K){return glyphs[key];}

export function ToolGlyph({ tool, size = 16 }: { tool: string; size?: number }) {
  const key = toolGlyphKey(tool);
  return <IconGlyph glyph={glyphs[key]} name={"tool-" + key} size={size} />;
}
