/**
 * plan-pet-realtime-1：新版桌宠实时活动流与工具可读化。
 *
 * 解决的问题：
 *  ① 消费 thinking.delta / thinking.done / token.delta / token.done / tool.call / tool.result；
 *  ② 消费 server-rs 在 sync.request 后下发的 session.live 快照，按 live_rev 去重防止乱序回退；
 *  ③ 识别并过滤子代理并发增量，避免主任务浮窗被子代理输出频繁覆盖；
 *  ④ 补齐新版 desktop_* / browser_* / workflow_* / glob_files / subagent_* 工具中文动词与目标提取。
 */
import type { ActivityKind } from "../features/windows/petIcons";
import type { PetServerEvent } from "./petWs";

export type LiveKind = "thinking" | "message" | "tool" | "result";

export interface LiveItem {
  id: number;
  kind: LiveKind;
  text: string;
  at: number;
  tool?: string;
  args?: Record<string, unknown>;
  argsPreview?: string;
  streaming?: boolean;
  ok?: boolean;
}

export interface ToolDisplay {
  kind: ActivityKind;
  verb: string;
  doneVerb: string;
  target: string;
}

export interface ActivityLine {
  kind: ActivityKind;
  verb: string;
  target: string;
}

const TOOL_MAP: Record<string, { kind: ActivityKind; verb: string; doneVerb: string }> = {
  fs_read: { kind: "read", verb: "读取文件", doneVerb: "已读取" },
  read_attachment: { kind: "read", verb: "读取附件", doneVerb: "已读取" },
  view_image: { kind: "read", verb: "查看图片", doneVerb: "已查看" },
  fs_list: { kind: "folder", verb: "浏览目录", doneVerb: "已列出" },
  glob_files: { kind: "search", verb: "查找文件", doneVerb: "已查找" },
  outline: { kind: "tree", verb: "查看结构", doneVerb: "已查看" },
  fs_write: { kind: "edit", verb: "编辑文件", doneVerb: "已编辑" },
  editor_apply_diff: { kind: "edit", verb: "编辑文件", doneVerb: "已编辑" },
  multi_file_edit: { kind: "edit", verb: "批量编辑", doneVerb: "已编辑" },
  fs_grep: { kind: "search", verb: "搜索代码", doneVerb: "已搜索" },
  grep: { kind: "search", verb: "搜索代码", doneVerb: "已搜索" },
  codebase_search: { kind: "search", verb: "搜索代码", doneVerb: "已搜索" },
  symbol_search: { kind: "search", verb: "查找符号", doneVerb: "已查找" },
  memory_search: { kind: "search", verb: "搜索记忆", doneVerb: "已搜索" },
  memory_write: { kind: "edit", verb: "记录记忆", doneVerb: "已记录" },
  terminal_exec: { kind: "run", verb: "执行命令", doneVerb: "已执行" },
  terminal_bg_status: { kind: "run", verb: "查看进程", doneVerb: "已查看" },
  terminal_bg_kill: { kind: "run", verb: "结束进程", doneVerb: "已结束" },
  ci_run: { kind: "run", verb: "运行检查", doneVerb: "已运行" },
  web_fetch: { kind: "web", verb: "抓取网页", doneVerb: "已抓取" },
  web_search: { kind: "web", verb: "搜索网络", doneVerb: "已搜索" },
  google: { kind: "web", verb: "搜索网络", doneVerb: "已搜索" },
  duckduckgo: { kind: "web", verb: "搜索网络", doneVerb: "已搜索" },
  workbuddy_search: { kind: "web", verb: "搜索网络", doneVerb: "已搜索" },
  git: { kind: "run", verb: "执行 Git", doneVerb: "已执行" },
  git_status: { kind: "read", verb: "查看状态", doneVerb: "已查看" },
  git_diff: { kind: "read", verb: "查看变更", doneVerb: "已查看" },
  git_root: { kind: "read", verb: "定位仓库", doneVerb: "已定位" },
  todo_write: { kind: "tree", verb: "更新清单", doneVerb: "已更新" },
  ask_user_question: { kind: "message", verb: "询问用户", doneVerb: "已询问" },
  spawn_subagent: { kind: "other", verb: "派发子代理", doneVerb: "已派发" },
  ask_subagent: { kind: "other", verb: "询问子代理", doneVerb: "已询问" },
  resume_subagent: { kind: "other", verb: "续跑子代理", doneVerb: "已续跑" },
  manage_subagent: { kind: "other", verb: "管理子代理", doneVerb: "已处理" },
  collect_results: { kind: "other", verb: "收集结果", doneVerb: "已收集" },
  subagent_report: { kind: "message", verb: "子代理汇报", doneVerb: "已汇报" },
  subagent_done: { kind: "done", verb: "子代理完成", doneVerb: "已完成" },
  plan_workflow: { kind: "tree", verb: "规划工作流", doneVerb: "已规划" },
  start_workflow: { kind: "run", verb: "启动工作流", doneVerb: "已启动" },
  resume_workflow: { kind: "run", verb: "续跑工作流", doneVerb: "已续跑" },
  amend_workflow: { kind: "edit", verb: "调整工作流", doneVerb: "已调整" },
  decide_workflow: { kind: "message", verb: "工作流决策", doneVerb: "已决定" },
  cancel_workflow: { kind: "fail", verb: "取消工作流", doneVerb: "已取消" },
  workflow_status: { kind: "read", verb: "查询工作流", doneVerb: "已查询" },
  skill_view: { kind: "other", verb: "加载技能", doneVerb: "已加载" },
  goal_complete: { kind: "done", verb: "达成目标", doneVerb: "已完成" },
  compaction_index: { kind: "read", verb: "查看上下文", doneVerb: "已查看" },
  compaction_view: { kind: "read", verb: "读取上下文", doneVerb: "已读取" },
  outside_access: { kind: "folder", verb: "访问外部目录", doneVerb: "已访问" },
  mcp: { kind: "other", verb: "调用工具", doneVerb: "已调用" },
};

const BROWSER_LABELS: Record<string, string> = {
  navigate: "打开网页", screenshot: "网页截图", click: "点击页面", type: "输入内容",
  snapshot: "读取页面", evaluate: "执行脚本", tabs: "管理标签", get_text: "读取正文",
  press: "页面按键", scroll: "滚动页面", hover: "悬停元素", drag: "拖拽元素",
  fill: "填写表单", clipboard: "剪贴板", wait: "等待页面", logs: "查看日志",
  batch: "批量操作网页", downloads: "查看下载", recipe: "运行网页脚本",
};

const DESKTOP_LABELS: Record<string, string> = {
  observe: "观察屏幕", control: "操控桌面", click: "点击屏幕", drag: "拖拽屏幕",
  keys: "按键输入", type: "输入文本", scroll: "滚动画面", launch: "启动应用",
  batch: "批量操控",
};

function lookupTool(tool: string): { kind: ActivityKind; verb: string; doneVerb: string } {
  if (TOOL_MAP[tool]) return TOOL_MAP[tool];
  if (tool.startsWith("browser_")) {
    return { kind: "web", verb: BROWSER_LABELS[tool.slice(8)] || "操作浏览器", doneVerb: "已操作" };
  }
  if (tool.startsWith("desktop_")) {
    return { kind: "run", verb: DESKTOP_LABELS[tool.slice(8)] || "操控桌面", doneVerb: "已操控" };
  }
  if (tool.startsWith("mcp_")) {
    return { kind: "other", verb: "调用插件工具", doneVerb: "已调用" };
  }
  return { kind: "other", verb: "调用工具", doneVerb: "已调用" };
}

function str(v: unknown): string { return typeof v === "string" ? v : ""; }
function isObj(v: unknown): v is Record<string, unknown> { return !!v && typeof v === "object" && !Array.isArray(v); }
function num(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function shortenPath(p: string): string {
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  return parts.length <= 2 ? parts.join("/") : parts.slice(-2).join("/");
}

function oneLine(text: string, max = 72): string {
  const s = text.replace(/\s+/g, " ").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function parseArgsPreview(raw: string): Record<string, unknown> | undefined {
  const s = String(raw || "").trim();
  if (!s) return undefined;
  try {
    const v = JSON.parse(s);
    return isObj(v) ? v : undefined;
  } catch {
    const out: Record<string, unknown> = {};
    const grab = (key: string): string => {
      const m = s.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.){0,160})`));
      return m ? m[1].replace(/\\\\/g, "\\").replace(/\\"/g, '"') : "";
    };
    const path = grab("path") || grab("file_path") || grab("file");
    if (path) out.path = path;
    const cmd = grab("command") || grab("cmd");
    if (cmd) out.command = cmd;
    const q = grab("pattern") || grab("query") || grab("keyword") || grab("symbol") || grab("goal");
    if (q) out.query = q;
    const url = grab("url");
    if (url) out.url = url;
    const title = grab("title");
    if (title) out.title = title;
    const text = grab("text");
    if (text) out.text = text;
    return Object.keys(out).length > 0 ? out : undefined;
  }
}

export function toolTarget(tool: string, args?: Record<string, unknown>): string {
  const a = args || {};
  const path = str(a.path) || str(a.file_path) || str(a.file) || str(a.target_file);
  if (path) return shortenPath(path);
  const cmd = str(a.command) || str(a.cmd);
  if (cmd) return oneLine(cmd, 56);
  const app = str(a.app) || str(a.window) || str(a.title);
  if (app) return oneLine(app, 42);
  const query = str(a.pattern) || str(a.query) || str(a.keyword) || str(a.symbol) || str(a.goal) || str(a.name);
  if (query) return oneLine(query, 44);
  const url = str(a.url);
  if (url) return oneLine(url.replace(/^https?:\/\//, ""), 48);
  const label = str(a.label) || str(a.selector) || str(a.text);
  if (label && (tool.startsWith("desktop_") || tool.startsWith("browser_"))) return oneLine(label, 38);
  if (Array.isArray(a.edits)) return `${a.edits.length} 处修改`;
  if (Array.isArray(a.files)) return `${a.files.length} 个文件`;
  if (Array.isArray(a.todos)) return `${a.todos.length} 项清单`;
  if (Array.isArray(a.actions) || Array.isArray(a.steps)) {
    const n = Array.isArray(a.actions) ? a.actions.length : (a.steps as unknown[]).length;
    return `${n} 个步骤`;
  }
  if (Array.isArray(a.questions)) return `${a.questions.length} 个问题`;
  const slug = str(a.slug);
  if (slug) return slug;
  const subName = str(a.role) || str(a.name);
  if (tool.includes("subagent") && subName) return oneLine(subName, 36);
  return "";
}

export function toolDisplay(tool: string, args?: Record<string, unknown>, argsPreview?: string): ToolDisplay {
  const parsed = isObj(args) && Object.keys(args).length > 0 ? args : parseArgsPreview(argsPreview || "");
  return { ...lookupTool(tool), target: toolTarget(tool, parsed) };
}

export function liveToLine(item: LiveItem): ActivityLine {
  if (item.kind === "thinking") return { kind: "thinking", verb: "思考中", target: item.text };
  if (item.kind === "message") return { kind: "message", verb: "回复中", target: item.text };
  const d = toolDisplay(item.tool || "", item.args, item.argsPreview);
  const done = item.kind === "result";
  return {
    kind: done && item.ok === false ? "fail" : d.kind,
    verb: done ? d.doneVerb : d.verb,
    target: d.target,
  };
}

const MAX_LIVE_ITEMS = 6;
const MAX_STREAM_CHARS = 65536;
const KEEP_STREAM_TAIL = 16384;

/** 仅裁剪开头空白换行，保留正文换行以支持 LiveTicker 上滚切行；超长流仅保留末尾窗口防内存膨胀。 */
function trimStream(text: string): string {
  const cleaned = String(text || "").replace(/^[\r\n]+/, "");
  if (cleaned.length <= MAX_STREAM_CHARS) return cleaned;
  const tail = cleaned.slice(-KEEP_STREAM_TAIL);
  const nl = tail.indexOf("\n");
  return nl >= 0 ? tail.slice(nl + 1) : tail;
}

export class LiveActivityTracker {
  private items: LiveItem[] = [];
  private stream: LiveItem | null = null;
  private lastTool: { tool: string; args?: Record<string, unknown>; argsPreview: string } | null = null;
  private mainAgentId: number | null = null;
  private activeTurnId: number | null = null;
  private lastRev = -1;
  private seq = 0;
  private dirty = false;

  reset() {
    this.items = [];
    this.stream = null;
    this.lastTool = null;
    this.mainAgentId = null;
    this.activeTurnId = null;
    this.lastRev = -1;
    this.dirty = true;
  }

  private push(kind: LiveKind, text: string, extra?: Partial<LiveItem>): LiveItem | null {
    const t = trimStream(text);
    if (!t && !extra?.tool) return null;
    const item: LiveItem = { id: ++this.seq, kind, text: t, at: Date.now(), ...extra };
    this.items = [item, ...this.items].slice(0, MAX_LIVE_ITEMS);
    this.dirty = true;
    return item;
  }

  private append(kind: LiveKind, delta: string) {
    if (!delta) return;
    if (this.stream && this.stream.kind === kind) {
      this.stream.text = trimStream(this.stream.text + delta);
      this.stream.at = Date.now();
      this.dirty = true;
      return;
    }
    if (!trimStream(delta)) return;
    this.stream = this.push(kind, delta, { streaming: true });
  }

  private endStream(kind: LiveKind) {
    if (this.stream && this.stream.kind === kind) {
      this.stream.streaming = false;
      this.stream = null;
      this.dirty = true;
    }
  }

  private isForeignAgent(p: Record<string, unknown>): boolean {
    if (p.is_subagent === true) return true;
    const aid = num(p.agent_id);
    if (aid == null || aid <= 0) return false;
    // 未记录主线程 agent_id 时，以首条非子代理事件锚定主线程；
    // 仅在事件是明确的子代理通知（subag:*）时拒绝认作主线程。
    const ck = str(p.call_key);
    if (ck.startsWith("subag:")) return true;
    if (this.mainAgentId == null) return false;
    return aid !== this.mainAgentId;
  }

  /** 从 server-rs 的 session.live 快照恢复当前回合实时状态。 */
  private applyLiveSnapshot(p: Record<string, unknown>) {
    const tid = num(p.turn_id);
    const rev = num(p.rev);
    if (tid != null && this.activeTurnId != null && tid < this.activeTurnId) return;
    if (rev != null && this.activeTurnId === tid && rev < this.lastRev) return;

    this.items = [];
    this.stream = null;
    this.lastTool = null;
    if (tid != null) this.activeTurnId = tid;
    if (rev != null) this.lastRev = rev;

    const rawLive = str(p.live);
    const rawThink = str(p.thinking);
    const liveText = trimStream(rawLive);
    const thinkText = trimStream(rawThink);
    const rawTools = isObj(p.tool_events) ? Object.values(p.tool_events).filter(isObj) : [];
    const lastToolEntry = rawTools.length > 0 ? rawTools[rawTools.length - 1] : null;
    const lastTextEnd = lastToolEntry ? (num(lastToolEntry.text_end) ?? 0) : 0;
    const lastThinkEnd = lastToolEntry ? (num(lastToolEntry.thinking_end) ?? 0) : 0;

    if (thinkText) this.push("thinking", thinkText, { streaming: false });
    if (lastToolEntry) {
      const tool = str(lastToolEntry.tool);
      const args = isObj(lastToolEntry.args) ? lastToolEntry.args : undefined;
      const argsPreview = str(lastToolEntry.args_preview);
      const hasResult = lastToolEntry.ok !== undefined || lastToolEntry.output_preview !== undefined;
      if (tool) {
        this.lastTool = { tool, args, argsPreview };
        this.push(hasResult ? "result" : "tool", "", {
          tool, args, argsPreview, ok: lastToolEntry.ok !== false,
        });
      }
    }
    if (liveText && (!lastToolEntry || rawLive.length > lastTextEnd)) {
      this.stream = this.push("message", liveText, { streaming: true });
    } else if (!lastToolEntry && thinkText && rawThink.length >= lastThinkEnd) {
      this.stream = this.push("thinking", thinkText, { streaming: true });
    }
    this.dirty = true;
  }

  handle(ev: PetServerEvent): boolean {
    const p = isObj(ev.payload) ? ev.payload : {};
    const rev = num(p.live_rev);

    if (ev.event === "session.live") {
      this.applyLiveSnapshot(p);
      return true;
    }
    if (ev.event === "turn.started") {
      this.reset();
      this.activeTurnId = num(p.turn_id);
      const aid = num(p.agent_id);
      if (aid != null && aid > 0 && p.is_subagent !== true) this.mainAgentId = aid;
      return true;
    }
    if (rev != null && this.lastRev >= 0 && rev <= this.lastRev) return false;
    if (ev.event === "turn.completed" || ev.event === "turn.cancelled" || ev.event === "turn.interrupted" || ev.event === "turn.failed") {
      this.endStream("thinking");
      this.endStream("message");
      return true;
    }
    if (this.isForeignAgent(p)) return false;

    const tid = num(p.turn_id);
    if (tid != null && this.activeTurnId != null && tid !== this.activeTurnId) return false;
    if (this.mainAgentId == null && p.is_subagent !== true) {
      const aid = num(p.agent_id);
      if (aid != null && aid > 0 && !str(p.call_key).startsWith("subag:")) this.mainAgentId = aid;
    }
    if (rev != null) this.lastRev = rev;

    switch (ev.event) {
      case "thinking.delta":
        this.append("thinking", str(p.delta));
        return true;
      case "thinking.done":
        this.endStream("thinking");
        return true;
      case "token.delta":
        this.append("message", str(p.delta));
        return true;
      case "token.done":
        this.endStream("message");
        return true;
      case "tool.call": {
        this.endStream("thinking");
        this.endStream("message");
        const tool = str(p.tool);
        const args = isObj(p.args) ? p.args : undefined;
        const argsPreview = str(p.args_preview);
        if (tool) {
          this.lastTool = { tool, args, argsPreview };
          this.push("tool", "", { tool, args, argsPreview });
          return true;
        }
        return false;
      }
      case "tool.result": {
        const tool = str(p.tool) || this.lastTool?.tool || "";
        if (!tool) return false;
        const prev = this.lastTool;
        const same = prev && prev.tool === tool;
        this.push("result", "", {
          tool,
          args: same ? prev.args : undefined,
          argsPreview: same ? prev.argsPreview : "",
          ok: p.ok !== false,
        });
        return true;
      }
      default:
        return false;
    }
  }

  consume(): LiveItem[] | null {
    if (!this.dirty) return null;
    this.dirty = false;
    return this.items.slice();
  }

  snapshot(): LiveItem[] {
    return this.items.slice();
  }
}
