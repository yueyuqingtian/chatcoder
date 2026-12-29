import { BUILTIN_MODES, EFFORT_RANK } from "../composer/modeMeta";
import { type BrowserRef } from "../../store/chat";

/** plan-20261009-ui U2：+ 浮窗中执行模式的顺序改为「智能体 → 计划 → 只读」——
 *  最常用的默认模式排在最上，自定义模式排在其后（保持后端返回的相对顺序）。 */
const BUILTIN_MODE_ORDER: readonly string[] = BUILTIN_MODES;

const BROWSER_REF_LABEL: Record<BrowserRef["kind"], string> = {
  element: "元素标注", screenshot: "网页截图", dom: "DOM 快照", console: "控制台求值",
  page: "网页分析", diagnostic: "页面诊断", selection: "选区问 AI",
};

/** v7: 取模型支持的最高思考档位（无支持返回 null）——新建任务冷启动默认 */
function maxEffortOf(reasoningEfforts?: string[] | null): string | null {
  if (!reasoningEfforts || reasoningEfforts.length === 0) return null;
  return reasoningEfforts.reduce((best, cur) =>
    (EFFORT_RANK[cur] ?? -1) > (EFFORT_RANK[best] ?? -1) ? cur : best,
  );
}

export interface ComposerCoreProps {
  variant?: "default" | "chat" | "home" | "compact";
  projectId?: number | null;
  sessionId?: number | null;
  /** 首页变体：会话创建并发出首条消息后回调（宿主用于离开空态页） */
  onStarted?: () => void;
  /** 是否响应「聚焦输入框」请求（chatcoder:focus-composer）：主输入框响应，侧栏子会话输入框不抢焦点 */
  followFocusRequest?: boolean;
}

/** plan-238-1210 (A2): 引用 chips（@文件 / $技能）——不再内嵌进输入文本。
 *  plan-693-2868（P1）：新增 "microapp"（微应用引用，值为 appId）——
 *  与 client.ComposerRefOut、drafts.ComposerRefDraft 三处必须同步，漏一处 tsc 就报错。 */
export type ComposerRefKind = "file" | "dir" | "skill" | "mcp" | "plugin" | "session" | "microapp" | "ui-selection";

export interface ComposerRef {
  project_label?: string;
  /** plan-282-1441（#9）：新增 "mcp"（连接器）与 "plugin"（插件）引用
   *  plan-633-2604（R3）：新增 "dir"（拖入的文件夹，值为目录路径，AI 侧用 fs_list 自行查看）
   *  plan-693-2868（P1）：新增 "microapp"（微应用，值为 appId；version 另存，供「查看界面」按版本开标签）
   *  plan-interactive-ui：新增 "ui-selection"（消息流交互版式勾选引用） */
  kind: ComposerRefKind;
  /** 原始值：文件为工作区相对路径，目录为绝对路径，技能为技能名，连接器/插件为各自名称，微应用为 appId */
  value: string;
  /** 展示名 */
  label: string;
  /** plan-693-2868（P1）：仅微应用引用使用——记录注入时的版本，避免升级后打开成另一个版本 */
  version?: string;
  /** plan-interactive-ui：交互方案引用携带的选中详情与源码摘要 */
  detail?: string;
}

/** 引用 chips → 随消息文本追加的可读引用行（模型可见；后端仍为纯文本透传）。
 *  plan-633-2604（R3）：`workspaceRoot` 为当前项目根目录，用来标注拖入的目录是否在工作区外
 *  （只提示、不自动提权，读取仍走审批策略）。 */
export function buildRefsSuffix(refs: ComposerRef[], workspaceRoot?: string | null): string {
  if (refs.length === 0) return "";
  const files = refs.filter((r) => r.kind === "file").map((r) => `@${r.value}`);
  const skills = refs.filter((r) => r.kind === "skill").map((r) => `$${r.value}`);
  // plan-282-1441（#9）：连接器引用——写明"使用连接器"，引导模型走对应 MCP 工具
  const connectors = refs.filter((r) => r.kind === "mcp").map((r) => r.value);
  const pluginRefs = refs.filter((r) => r.kind === "plugin").map((r) => r.value);
  // plan-633-2604（R3）：目录引用——写明"可用 fs_list 查看"，否则模型不知道这个路径是可以翻开的
  const dirs = refs.filter((r) => r.kind === "dir").map((r) => r.value);
  const lines: string[] = [];
  const sessions = refs.filter((r) => r.kind === "session");
  if (sessions.length) lines.push(`引用会话：${JSON.stringify(sessions.map((r) => ({ id: Number(r.value), title: r.label })))}（可通过会话上下文读取工具分页或按关键词查询）`);
  if (files.length > 0) lines.push(`引用文件：${files.join("、")}`);
  if (dirs.length > 0) lines.push(`引用文件夹：${dirs.map((d) => withOutsideHint(d, workspaceRoot)).join("、")}（可用 fs_list 查看其中内容）`);
  if (skills.length > 0) lines.push(`使用技能：${skills.join("、")}`);
  if (connectors.length > 0) lines.push(`使用连接器：${connectors.join("、")}`);
  if (pluginRefs.length > 0) lines.push(`使用插件：${pluginRefs.join("、")}`);
  // plan-693-2868（P1）：微应用引用——写明 appId（调 microapp_call 靠它定位），
  // 并说明「界面是否打开与本次注入无关」，避免模型误以为用户已经看着界面。
  const microApps = refs.filter((r) => r.kind === "microapp");
  if (microApps.length > 0) {
    lines.push(`使用微应用：${microApps.map((r) => `${r.label}（appId=${r.value}${r.version ? `, version=${r.version}` : ""}）`).join("、")}（用 microapp_call 调用其方法；用户只注入了引用，界面未打开）`);
  }
  const uiSelections = refs.filter((r) => r.kind === "ui-selection");
  if (uiSelections.length > 0) {
    lines.push(`已选交互方案：${uiSelections.map((r) => `${r.label}（${r.value}）`).join("、")}`);
  }
  return lines.join("\n");
}

/** plan-633-2604（R3）：拖入的目录不在当前工作区内时加一句提示（不自动提权）。
 *  用路径前缀比对（统一斜杠 / 大小写，Windows 路径不区分大小写）。 */
function withOutsideHint(dir: string, workspaceRoot?: string | null): string {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const root = workspaceRoot ? norm(workspaceRoot) : "";
  if (!root) return dir;
  const inside = norm(dir) === root || norm(dir).startsWith(`${root}/`);
  return inside ? dir : `${dir}（该目录在工作区外，读取需按审批流程）`;
}

/* plan-75-332: 原审批参数视图（APPROVAL_FIELD_LABELS / clipApprovalText / safeJsonText /
 * formatApprovalValue / approvalArgRows / ApprovalArgsView）已随旧遮罩弹窗一并移除——
 * 参数渲染逻辑迁至 ApprovalCard.tsx（与卡片本身放在一起，避免跨文件找同一件事）。 */

/** token 数量格式化（k 单位，去掉多余的 .0）；圆环浮层与旧调用共用的工具函数。 */
function formatK(value: number): string {
  return (Math.max(0, value) / 1000).toFixed(value >= 10000 ? 0 : 1).replace(/\.0$/, "");
}

/** 直接替换输入框的向导式提问卡片组件（对齐参考图 paste-20260829121505.png） */
/** v36 紧急修复：模型可能把选择题选项写成 [{label, description}] 对象数组（工具 schema 要求 string[]）。
 *  对象被当作 React 子元素渲染会直接抛 React #31「Objects are not valid as a React child」整页崩溃。
 *  这里统一压成展示文本：label — description（缺 label 用 description，其余 JSON 化兜底）。 */
function normalizeQuestionOption(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const pick = (keys: string[]): string => {
      for (const k of keys) {
        const v = rec[k];
        if (typeof v === "string" && v.trim()) return v.trim();
      }
      return "";
    };
    const label = pick(["label", "text", "title", "value", "name"]);
    const desc = pick(["description", "desc", "detail", "hint"]);
    if (label && desc) return `${label} — ${desc}`;
    if (label || desc) return label || desc;
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  return String(raw ?? "");
}

/** 原生支持 field-sizing 时，自定义回答的高度完全由内容驱动（见 .question-wizard-custom-input），
 *  输入、切题清空、返回上一题恢复多行答案都由浏览器自动撑高 / 回落，不再依赖 JS 测高的执行时机。
 *  Electron 44（Chromium 142）支持；不支持的环境仍走下面的 JS 兜底。 */
const supportsFieldSizing =
  typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("field-sizing", "content");

export { BROWSER_REF_LABEL, BUILTIN_MODE_ORDER, formatK, maxEffortOf, normalizeQuestionOption, supportsFieldSizing };
