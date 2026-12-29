// plan-ui02-1 沿用老版 ToolGlyphs 的动作映射，避免引入 React 图标组件。
import {h} from "vue";
import GlyphView from "../design/atoms/Glyph.vue";
import { GLYPHS, type GlyphKey } from "../../../client/src/components/iconkit/glyphs";
import { normalizeToolName, toolLabel } from "../../../client/src/components/chat/toolLabels";
import { processGroupState } from "../../../client/src/components/chat/processGroupState";
import { isWriteLeaf, type ToolLeaf, type ProcessItem } from "../../../client/src/components/chat/timeline.shared";
import { data, extractArgs, extractCommand, text, tool, toolVerb, type Group } from "./tools";
import type { Glyph } from "../plugins/rowTip";
import type { ActionLine } from "../plugins/actionHeading";
const glyphs = {
  read: "fileText", write: "edit", patch: "diff", list: "folderOpen", grep: "inspect",
  term: "terminal", web: "global", search: "search", git: "branches", agent: "robot",
  ask: "message", collect: "stack", ci: "experiment", memory: "brain", image: "picture",
  todo: "listChecks", question: "questionCircle", mcp: "api", think: "bulb", other: "tool",
  script: "code", readtext: "read", snapshot: "window", click: "pointer", type: "textCursor",
  key: "keyboard", scroll: "scroll", wait: "clockCircle", clipboard: "profile",
  download: "download", batch: "block", recipe: "partition", tabs: "tabs", logs: "unorderedList",
  cluster: "appstore",
} satisfies Record<string, GlyphKey>;
type K = keyof typeof glyphs;

const TOOL_KEY: Record<string, K> = {
  fs_read: "read", fs_write: "write", fs_edit: "patch", editor_apply_diff: "patch", fs_list: "list", fs_grep: "grep",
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
  desktop_focus: "click", desktop_watch_click: "click", desktop_observe: "snapshot", desktop_zoom: "search",
  desktop_drag: "click", desktop_launch: "tabs", compaction_search: "search",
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


export const chevron:Glyph={d:"M9 18 15 12 9 6",stroke:1.75,size:11,name:"chevron-right"};
export function actionIcon(name:string):Glyph{
  const key=toolGlyphKey(name);
  return {d:GLYPHS[toolGlyphName(key)]??GLYPHS.tool,name:"tool-"+key,size:16,stroke:1.88};
}
export function leafOf(g:Group):ToolLeaf{
  const first=data(g.first?.content), r=data(g.reply?.content??g.extra);
  const args=extractArgs(first.args??first.arguments??r.args??r.args_preview);
  const name=normalizeToolName(tool(g));
  const stat=data(r.change_stat);
  const command=["terminal_exec","bash","shell","shell_exec","run_command","execute_command","exec_command","ci_run"].includes(name);
  const code=command&&typeof r.returncode==="number"&&Number.isSafeInteger(r.returncode)?r.returncode:undefined;
  const err=typeof r.error==="string"?!!r.error.trim():r.error!=null&&r.error!==false;
  // An archived message, elapsed time, or empty error string is not a success receipt.
  const ok=r.ok===false||err||code!=null&&code!==0?false:r.ok===true||code===0?true:null;
  return {callKey:g.key,tool:name==="fs_edit"?"editor_apply_diff":name==="grep"?"fs_grep":name==="multi_edit"?"multi_file_edit":name,
    args,agentName:text(first.agent_name),threadId:g.first?.thread_id??null,turnId:g.first?.turn_id??null,
    ok,output:text(r.output??r.output_preview),
    error:text(r.error)||null,durationMs:typeof r.duration_ms==="number"?r.duration_ms:null,
    changeStat:typeof stat.additions==="number"?{path:text(stat.path),additions:stat.additions,deletions:Number(stat.deletions)||0}:null,
    image:null};
}
export function processState(groups:Group[],thoughts:number,running=false){
  const items:ProcessItem[]=[{kind:"tools",firstId:0,nodes:groups.map(g=>({kind:"leaf",leaf:leafOf(g)}))}];
  for(let n=0;n<thoughts;n++)items.push({kind:"thinking",expandKey:String(n)});
  return processGroupState(items,items.map((_,i)=>i),running,{},running);
}
export function actionLine(leaf:ToolLeaf, expanded:boolean, toggle:()=>void):ActionLine{
  const path=leafPath(leaf)??"";
  const label=toolLabel(leaf.tool);
  const summary=path?"":leafSummary(leaf);
  const meta=leafMeta(leaf);
  const file=path.replaceAll("\\","/").split("/");
  const name=file.pop();
  return {kind:"item",icon:actionIcon(leaf.tool),chevron:{...chevron,size:12},
    warning:{d:GLYPHS.exclamationCircle,stroke:2.12,size:13,name:"alert-circle"},
    verb:toolVerb(leaf.tool,false),write:isWriteLeaf(leaf),expandable:true,expanded,toggle,
    running:leaf.ok===null,failed:leaf.ok===false,stat:leaf.changeStat,
    path,name,file:()=>h(GlyphView,{path:GLYPHS.fileText,size:14}),dir:file.join("/"),
    summary,noun:!path&&(label.alwaysNoun||!summary)?label.noun:undefined,meta:meta?"· "+meta:undefined};
}

// plan-ui05-1 沿用老版纯文本摘要算法，隔离旧视图依赖。
function browserSummary(leaf: ToolLeaf): string {
  const a = (leaf.args ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  if (leaf.ok !== null && leaf.output && leaf.tool !== "browser_snapshot" && leaf.tool !== "browser_get_text") {
    const first = leaf.output.split("\n")[0].trim();
    const stripped = first.replace(/^(已打开|截图完成)[：:]\s*/, "").replace(/^已[^\s：:]{1,6}\s+/, "");
    if (stripped) return stripped;
  }
  switch (leaf.tool) {
    case "browser_navigate":
      return str(a.url) || ({ back: "后退", forward: "前进", reload: "刷新" } as Record<string, string>)[str(a.action)] || "";
    case "browser_type": return str(a.text) ? `「${str(a.text).slice(0, 40)}」` : "";
    case "browser_press": return str(a.keys);
    case "browser_scroll":
      if (str(a.to)) return a.to === "top" ? "到顶部" : "到底部";
      return ({ up: "向上", down: "向下", left: "向左", right: "向右" } as Record<string, string>)[str(a.direction)] || "";
    case "browser_batch": return Array.isArray(a.actions) ? `${a.actions.length} 步` : "";
    case "browser_snapshot": return str(a.query) ? `查找「${str(a.query)}」` : "";
    case "browser_tabs":
      return ({ list: "查看标签", new: "新建标签", select: "切换标签", close: "关闭标签" } as Record<string, string>)[str(a.action) || "list"] || "";
    case "browser_clipboard":
      return ({ copy: "复制", cut: "剪切", paste: "粘贴", select_all: "全选" } as Record<string, string>)[str(a.action)] || "";
    default: return str(a.text) || str(a.ref) || str(a.selector) || "";
  }
}

function leafPath(leaf: ToolLeaf): string | null {
  const p = leaf.args?.path;
  if (typeof p === "string" && p) return p;
  const file = leaf.args?.file_path ?? leaf.args?.filepath;
  if (typeof file === "string" && file) return file;
  const directory = leaf.args?.directory ?? leaf.args?.target_directory;
  if (typeof directory === "string" && directory) return directory;
  // v25: 工具伪装写盘（terminal_exec 等）路径来自 change_stat
  if (leaf.changeStat?.path) return leaf.changeStat.path;
  return null;
}

/** 非文件类工具的行内摘要（命令/查询词/清单步骤）——完整展示首行，仅由 CSS 截断 */
function leafSummary(leaf: ToolLeaf): string {
  if (leaf.tool === "todo_write") {
    const todos = Array.isArray(leaf.args?.todos) ? (leaf.args?.todos as Array<{ content?: string; status?: string }>) : [];
    const activeTodo = todos.find((t) => t?.status === "in_progress") || todos.find((t) => t?.status === "pending") || todos[0];
    if (typeof activeTodo?.content==="string") return activeTodo.content.split("\n")[0];
    return `共 ${todos.length} 项清单`;
  }
  if (leaf.tool === "ask_user_question") {
    // plan-20261025-shell：行内直接给出第一个问题（题数放到行尾计数），比「已询问 N 个问题」更有信息量
    const qs = Array.isArray(leaf.args?.questions) ? (leaf.args?.questions as Array<{ question?: string }>) : [];
    return text(qs[0]?.question).split("\n")[0] || "向用户发起询问";
  }
  if (leaf.tool.startsWith("browser_")) return browserSummary(leaf);
  // plan-693-2868（P1）：微应用调用——行内直接给「appId · method」，
  // 用户扫一眼就知道 AI 动的是哪个应用的哪个方法（展开区见 MicroAppCallView）。
  if (leaf.tool === "microapp_call") {
    const a = (leaf.args ?? {}) as Record<string, unknown>;
    const appId = typeof a.appId === "string" ? a.appId : typeof a.app_id === "string" ? a.app_id : "";
    const method = typeof a.method === "string" ? a.method : "";
    if (appId || method) return [appId, method].filter(Boolean).join(" · ");
  }
  if (/^subagent_(?:question|report|completion)$/.test(leaf.tool)) {
    // plan-20261223-subagent-notice：行内直接给出「#N「任务标题」」，与老版子代理通知行一致。
    const a = (leaf.args ?? {}) as Record<string, unknown>;
    const agent = typeof a.agent_id === "number" && a.agent_id > 0 ? `#${a.agent_id}` : "";
    const title = typeof a.title === "string" && a.title ? `「${a.title}」` : "";
    return [agent, title].filter(Boolean).join(" ") || "";
  }
  if (/^subsession_(?:question|report|result)$/.test(leaf.tool)) {
    const a = (leaf.args ?? {}) as Record<string, unknown>;
    return typeof a.title === "string" && a.title ? `「${a.title}」` : "";
  }
  const cmd = extractCommand((leaf.args ?? {}) as Record<string, unknown>);
  if (cmd) return cmd.split(/\r?\n/).find(l => l.trim())?.trim() ?? "";
  const q = leaf.args?.query ?? leaf.args?.pattern ?? leaf.args?.url;
  if (typeof q === "string" && q.trim() && !/^\s*[\{\[]/.test(q)) return q.trim().split(/\r?\n/)[0];
  return "";
}

/** plan-20261025-shell（需求 1）：行尾计数 / 状态（清单进度「2/7」、问题数、后台命令结束态），灰色小字。 */
function leafMeta(leaf: ToolLeaf): string {
  if (leaf.tool === "todo_write") {
    const todos = Array.isArray(leaf.args?.todos) ? (leaf.args?.todos as Array<{ status?: string }>) : [];
    if (todos.length === 0) return "";
    return `${todos.filter((t) => t?.status === "completed").length}/${todos.length}`;
  }
  if (leaf.tool === "ask_user_question") {
    const n = ((leaf.args?.questions as unknown[] | undefined) || []).length;
    return n > 1 ? `${n} 题` : "";
  }
  if (leaf.tool === "bg_command_stopped") return "已停止";
  if (/^subagent_(?:question|report|completion)$/.test(leaf.tool)) {
    const a = (leaf.args ?? {}) as Record<string, unknown>;
    return typeof a.status === "string" ? a.status : "";
  }
  if (leaf.tool === "subsession_result") {
    const a = (leaf.args ?? {}) as Record<string, unknown>;
    return typeof a.status === "string" ? a.status : "";
  }
  if (leaf.tool === "bg_command_done") return leaf.ok === false ? "失败" : "已结束";
  return "";
}

