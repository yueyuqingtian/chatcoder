import { createContext, memo, useEffect, useState } from "react";
import type { ToolLeaf } from "./timeline";
import { SEARCH_TOOLS, RUN_TOOLS } from "./timeline";
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { Tooltip } from "../ui/Tooltip";
import { IconAlertCircle, IconCheck, IconCopy } from "../icons";

/** ToolTree（v19）：工具调用展示。
 * - 非写操作：两次思考间连续 ≥2 合并为 action-cluster 行（运行中动词滚动切换，完成后摘要可展开）；
 * - 写操作：一行一次；紧邻同文件连续写合并为 write-merged（+N -M 累加，数字滚动动效）；
 * - 写行展开 = 真实变更（拉取 /turns/{id}/changes/diff 内联行级 diff）；点击文件名走右面板 DiffEditor；
 * - hover 不变色，仅显示展开箭头。
 */

/** v2.2 (对齐 zcode 3.14.2): 解析 grep 输出中的 `path:line:` 行 → [{path, line, rest}] */
function parseGrepLines(output: string): Array<{ path: string; line: number; rest: string }> {
  const out: Array<{ path: string; line: number; rest: string }> = [];
  const re = /^([^\s:][^:\n]*?):(\d+):\s?(.*)$/;
  for (const raw of output.split("\n")) {
    const m = raw.match(re);
    if (m) out.push({ path: m[1], line: Number(m[2]), rest: m[3] });
  }
  return out;
}

/** plan-20261116-flow-shine：工具行是否处于「本轮真在运行」态。
 *
 * 为什么需要：`leaf.ok === null` 只表示「没拿到 tool_result」，历史消息里同样会出现
 * （消息分页窗口尚未补齐、旧数据缺结果），此前一律按运行中渲染——进入会话时整轮历史工具行
 * 都带扫光（text-shine）与 1.2s 轮播。只有本轮确实在跑时才允许亮起运行态。
 *
 * 注意（plan-723-3029 R2）：本门控只覆盖「工具行」这一条路径，**不等于**进会话整屏扫光已根治。
 * 其余几条上游同样会亮，属另外几个改动点，不要再把注释写成「整屏扫光已解决」：
 *   · TurnGroup 的活动组把 `active` 硬编码为 true（「正在思考」扫光）；
 *   · ProcessGroup 的本地 queue 预览在 active 翻假后多亮一帧；
 *   · 缓存命中的快照把上次离开会话的 runningTurnId / isRunning 当视图真值恢复（共同根因）；
 *   · 消息流底部「等待响应…」（StreamingTail）同样吃这个陈旧 isRunning。
 * 本文件此处只做「live 由上游 roundActive 传入，缺省不亮」这一件事。 */
const ToolLiveContext = createContext(false);

/** plan-20261213-collab-parity：跨软件调用沿用工具行、状态和合并动画；
 *  文件预览及已随调用送达的详情交给所属工作台，不能请求普通会话的轮次。 */
export const ToolSurface = createContext<{
  openFile: (path: string, mode: "content" | "diff") => void;
  detail: (leaf: ToolLeaf) => React.ReactNode;
} | null>(null);

/** plan-20261016-ux（问题 4）：命令类工具——完成后即使没有输出也可展开，展开区给出「没有输出」提示卡 */
const COMMAND_TOOLS = new Set([...RUN_TOOLS, "git", "terminal_bg_status", "terminal_bg_kill", "bg_command_done", "bg_command_stopped"]);

/** 读文件类工具：只要有路径，展开区一律用编辑器式代码视图（不再按扩展名白名单判断） */
const FILE_CONTENT_TOOLS = new Set(["fs_read", "read_file_range"]);

/** plan-20261015-browser-agent：浏览器工具的行内摘要——完成后取结果首行里的操作对象（如「按钮「登录」」），
 *  运行中按参数推断（网址 / 文字 / 按键 / 方向），一行就能看清 AI 在页面上做了什么。 */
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

// plan-20261213-2：文件预览与查看输出是两个独立焦点，其余行用整行切换详情。
function disclosureProps(expanded: boolean, setExpanded: (next: boolean) => void) {
  return {
    role: "button",
    tabIndex: 0,
    "aria-expanded": expanded,
    onClick: () => setExpanded(!expanded),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
      e.preventDefault();
      setExpanded(!expanded);
    },
  };
}

function ToolFailure() {
  return <span className="tc-status fail"><IconAlertCircle size={13} />失败</span>;
}

/** plan-474-2105 组 C：主代理被邮箱打断时，工具结果会留下「转后台 / 让出等待」标记。
 *  这两种都不是失败——用中性标签单独表达，避免落到红色失败态里误导用户。 */
function interruptTagOf(leaf: ToolLeaf): string | null {
  if (leaf.output && leaf.output.includes("命令已转后台继续运行")) return "已转后台";
  if (leaf.error && leaf.error.trimStart().startsWith("[已让出等待]")) return "已让出等待";
  return null;
}

function leafPath(leaf: ToolLeaf): string | null {
  const p = leaf.args?.path;
  if (typeof p === "string" && p) return p;
  const file = leaf.args?.file_path;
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
    const todos = (leaf.args?.todos as Array<{ content?: string; status?: string }> | undefined) || [];
    const activeTodo = todos.find((t) => t.status === "in_progress") || todos.find((t) => t.status === "pending") || todos[0];
    if (activeTodo?.content) return activeTodo.content.split("\n")[0];
    return `共 ${todos.length} 项清单`;
  }
  if (leaf.tool === "ask_user_question") {
    // plan-20261025-shell：行内直接给出第一个问题（题数放到行尾计数），比「已询问 N 个问题」更有信息量
    const qs = (leaf.args?.questions as Array<{ question?: string }> | undefined) || [];
    return qs[0]?.question?.split("\n")[0] || "向用户发起询问";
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
  const cmd = leaf.args?.command ?? leaf.args?.cmd;
  if (typeof cmd === "string" && cmd) return cmd.split("\n")[0];
  const q = leaf.args?.query ?? leaf.args?.pattern ?? leaf.args?.url;
  if (typeof q === "string" && q) return q;
  return "";
}

/** plan-20261025-shell（需求 1）：行尾计数 / 状态（清单进度「2/7」、问题数、后台命令结束态），灰色小字。 */
function leafMeta(leaf: ToolLeaf): string {
  if (leaf.tool === "todo_write") {
    const todos = (leaf.args?.todos as Array<{ status?: string }> | undefined) || [];
    if (todos.length === 0) return "";
    return `${todos.filter((t) => t.status === "completed").length}/${todos.length}`;
  }
  if (leaf.tool === "ask_user_question") {
    const n = ((leaf.args?.questions as unknown[] | undefined) || []).length;
    return n > 1 ? `${n} 题` : "";
  }
  if (leaf.tool === "bg_command_stopped") return "已停止";
  if (leaf.tool === "bg_command_done") return leaf.ok === false ? "失败" : "已结束";
  return "";
}

/** 读文件 / 搜索类：合并行里全是它们时，动作词为「查阅」 */
const LOOKUP_TOOLS = new Set([
  ...SEARCH_TOOLS, "fs_read", "read_file_range", "fs_list", "view_image", "read_attachment", "read_session_context", "outline",
  "symbol_search", "feature_lookup", "skill_view", "compaction_index", "compaction_view", "git_diff",
]);

/** 合并行的动作词：含命令 → 执行；全是网页操作 → 浏览；全是读文件 / 搜索 → 查阅；其余 → 操作 */
function clusterVerb(leaves: ToolLeaf[]): string {
  if (leaves.some((l) => RUN_TOOLS.has(l.tool))) return "执行";
  if (leaves.every((l) => l.tool.startsWith("browser_"))) return "浏览";
  if (leaves.every((l) => LOOKUP_TOOLS.has(l.tool))) return "查阅";
  return "操作";
}

/** 合并行图标：必须和动作词一一对应（plan-630-2590 返工修复）。
 *
 * 两个问题一起修：
 *  ① **四类动作共用一张图**：此前无论查阅 / 执行 / 浏览 / 操作都渲染 `IconOperationCluster`，
 *     动作词区分了语义，图标却在拖后腿——用户扫一眼消息流分辨不出这行到底在干什么；
 *  ② **两套图标体系并排**：合并行用 antd 实心图形，而它下面展开的明细行用 `ToolGlyph` 自绘线条，
 *     同一列里一粗一细、一实一虚，观感就是「大小不一致」。
 *
 * 现在统一走 `ToolGlyph`：合并行与明细行同源，线宽由 `opticalStroke` 按尺寸换算，
 * 16px 下与相邻行完全一致；四类动作各取一个专属字形。
 *  · 查阅 = 读取（文件 + 扫描线）——读文件 / 搜索 / 看结构，统一是「获取信息」；
 *  · 执行 = 终端（提示符 + 光标）——跑命令这件事的独占符号；
 *  · 浏览 = 地球——全是浏览器工具时；
 *  · 操作 = 九宫块 + 十字（`cluster`）——「一叠不同的调用」本身就是这里要表达的意思。
 *
 * 两个必须守住的约束：
 *  ① 不要退回 antd 图标：那张表里 fs_read / fs_write / editor_apply_diff 都映射到
 *    `fileText` 同一个字形，用它做合并行图标等于又制造一次重复；
 *  ② 「操作」不能借任何具体工具的字形（曾经借用 collect_results 的层叠图），
 *    否则展开明细后第一行就是同一张图，看起来像「这行和里面那条是同一个操作」。
 *    所以给它单独开了 `cluster` 这个只用于聚合的字形。 */
export const CLUSTER_TOOL: Record<string, string> = {
  查阅: "fs_read",
  执行: "terminal_exec",
  浏览: "browser_navigate",
  操作: "cluster",
};

function ClusterGlyph({ verb }: { verb: string }) {
  return <ToolGlyph tool={CLUSTER_TOOL[verb] ?? "cluster"} size={16} />;
}

/** 展开卡片顶部的命令头（plan-20261025-shell 需求 1）：提示符 + 完整命令 + 复制。
 *  复制成功后图标原位换成对勾，按钮宽度不变。 */
const CommandHead = memo(function CommandHead({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <div className="tc-cmd">
      <span className="tc-cmd-ps" aria-hidden>$</span>
      <code className="tc-cmd-text">{text}</code>
      <Tooltip content={copied ? "已复制" : "复制命令"} side="top">
        <button
          type="button"
          className="ui-icon-btn size-xs tc-cmd-copy"
          aria-label="复制命令"
          onClick={(e) => { e.stopPropagation(); void navigator.clipboard?.writeText(text).then(() => setCopied(true)); }}
        >
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
        </button>
      </Tooltip>
    </div>
  );
});

/** v19: +N -M 数字滚动动效组件（值变化时旧数字上移出新数字） */
const ChangeStat = memo(function ChangeStat({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="tc-change-stat">
      <span className="tc-stat-roll tc-roll-up" key={`a${additions}`}>
        <span className="tc-add">+{additions}</span>
      </span>
      <span className="tc-stat-roll tc-roll-down" key={`d${deletions}`}>
        <span className="tc-del">-{deletions}</span>
      </span>
    </span>
  );
});

/** 按行切分（与服务端 splitlines 同口径）：
 *  去掉 BOM、兼容 CRLF，并丢弃末尾换行产生的空行——否则「文件末尾有无换行」
 *  会被前端当成多一行新增，出现摘要 +0 -0、展开却多一行的错位。 */
function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** v19: 简易行级 diff（before/after 文本 → add/del/ctx 行）。
 *
 *  plan-20261019-diff: 先裁掉公共前后缀，再只对差异段做 LCS——大文件里改动
 *  通常只占几行，裁剪后规模很小，不再一超过 1600 行就退化成「整篇删除+整篇新增」。
 *  差异段仍然过大时保留全量 -/+ 降级，避免前端卡死。 */
function simpleLineDiff(before: string, after: string): Array<{ type: "add" | "del" | "ctx"; text: string }> {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const head = a.slice(0, start);
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const tail = a.slice(endA);
  const out: Array<{ type: "add" | "del" | "ctx"; text: string }> = head.map((t) => ({ type: "ctx" as const, text: t }));
  const n = midA.length, m = midB.length;
  // 差异段规模上限：超过后退化为全量 -/+（对用户仍是完整内容，只是不区分公共行）
  if (n * m > 1_600_000) {
    out.push(...midA.map((t) => ({ type: "del" as const, text: t })));
    out.push(...midB.map((t) => ({ type: "add" as const, text: t })));
  } else {
    const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { out.push({ type: "ctx", text: midA[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: "del", text: midA[i] }); i++; }
      else { out.push({ type: "add", text: midB[j] }); j++; }
    }
    while (i < n) out.push({ type: "del", text: midA[i++] });
    while (j < m) out.push({ type: "add", text: midB[j++] });
  }
  out.push(...tail.map((t) => ({ type: "ctx" as const, text: t })));
  return out;
}

/** plan-89-387: 行级 diff 的行数统计（服务端未给 additions/deletions 时兜底） */
function countDiffLines(lines: Array<{ type: "add" | "del" | "ctx" }>): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const l of lines) {
    if (l.type === "add") additions++;
    else if (l.type === "del") deletions++;
  }
  return { additions, deletions };
}

/** v7(H) / plan-89-387: 从工具 args 提取「本次编辑」的兜底行级 diff。
 *
 *  用途：写盘记录尚未落库（运行中）或该 turn 无记录（老数据）时，让展开区仍能看到
 *  本次变更内容；覆盖 fs_write / editor_apply_diff / multi_file_edit 三种写工具。
 *  只使用调用参数（无法拿到写前内容时退化为全量新增行），落库后由权威 diff 覆盖。 */
function _pickStr(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v) return v;
  }
  return "";
}

/** edits 允许是数组，也允许模型把它作为 JSON 字符串传入（与后端容错保持一致）。 */
function _coerceEdits(raw: unknown): Array<Record<string, unknown>> {
  const keep = (v: unknown): Array<Record<string, unknown>> =>
    Array.isArray(v) ? (v.filter((e) => e && typeof e === "object") as Array<Record<string, unknown>>) : [];
  if (typeof raw !== "string") return keep(raw);
  if (!raw.trim()) return [];
  try {
    return keep(JSON.parse(raw));
  } catch {
    return [];
  }
}

function _editPath(e: Record<string, unknown>): string {
  for (const k of ["path", "file_path", "filepath"]) {
    const v = e[k];
    if (typeof v === "string" && v) return v.replace(/\\/g, "/");
  }
  return "";
}

function leafFallbackDiff(leaf: ToolLeaf, path: string | null): Array<{ type: "add" | "del" | "ctx"; text: string }> | null {
  const a = (leaf.args ?? {}) as Record<string, unknown>;
  if (leaf.tool === "fs_write") {
    const c = a.content;
    return typeof c === "string" && c ? simpleLineDiff("", c) : null;
  }
  if (leaf.tool === "editor_apply_diff") {
    const oldT = _pickStr(a, ["old_text", "old_string", "oldString"]);
    const newT = _pickStr(a, ["new_text", "new_string", "newString"]);
    if (!oldT && !newT) return null;
    return simpleLineDiff(oldT, newT);
  }
  if (leaf.tool === "multi_file_edit") {
    const edits = _coerceEdits(a.edits);
    if (!edits.length) return null;
    const rel = (path || "").replace(/\\/g, "/");
    // 优先匹配当前卡片路径；模型漏写 path 或路径写法不同时，若全部 edit 指向
    // 同一文件，直接取第一条（否则展开只能看到「变更加载失败」）。
    let hit = rel
      ? edits.find((e) => {
          const p = _editPath(e);
          return !!p && (p === rel || p.endsWith(rel) || rel.endsWith(p));
        })
      : edits[0];
    if (!hit) {
      const paths = new Set(edits.map(_editPath).filter(Boolean));
      if (paths.size === 1) hit = edits[0];
    }
    if (!hit) return null;
    const oldT = _pickStr(hit, ["old_text", "old_string", "oldString"]);
    const newT = _pickStr(hit, ["new_text", "new_string", "newString", "content"]);
    if (!oldT && !newT) return null;
    return simpleLineDiff(oldT, newT);
  }
  return null;
}

export {
    COMMAND_TOOLS, ChangeStat, ClusterGlyph, CommandHead, FILE_CONTENT_TOOLS, ToolFailure, ToolLiveContext,
    clusterVerb, countDiffLines, disclosureProps, interruptTagOf, leafFallbackDiff, leafMeta, leafPath,
    leafSummary, parseGrepLines, simpleLineDiff,
  };
