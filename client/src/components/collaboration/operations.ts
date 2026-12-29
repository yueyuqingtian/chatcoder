/** plan-20261213-collab-parity：统一历史快照和三端当前事件，不把命令的工作目录误当成改动。 */
import type { GitStatusOut, PreviewSource } from "../../api/client";
import { clusterToolLeaves, type ToolLeaf } from "../chat/timeline";
import { normalizeToolName } from "../chat/toolLabels";
import { compactArgument, inspectArguments } from "../chat/toolArguments";
import type { Agent, Job, PlanStep, Round, Tool, ToolKind } from "./model";
import { planDisplayInput, planFromTool } from "./agentProgress";

export type PreviewRequest = {
  path: string;
  mode: "diff" | "content";
  line?: number | null;
  resource?: PreviewSource;
  title?: string;
  paths?: string[];
  patch?: string;
  patches?: Record<string, string>;
  staged?: boolean;
  id: number;
};
export type OpenCollabFile = (path: string, context?: Omit<PreviewRequest, "path" | "id">) => void;

const absolute = /^(?:[A-Za-z]:|\/)/;
const windowsPath = /^(?:[A-Za-z]:|\/\/)/;

/** 外部 CLI 可返回绝对路径，预览接口只接受项目内文件。拒绝越界，不截取同名前缀目录。 */
export function projectFile(raw: string | undefined, root = ""): string {
  if (!raw || typeof raw !== "string" || /[\r\n\0]/.test(raw)) return "";
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  let value = raw.trim().replace(/\\/g, "/").replace(/^\/\/\?\//, "");
  if (windowsPath.test(base)) value = value.replace(/^\/(?=[A-Za-z]:\/)/, "");
  if (absolute.test(value)) {
    const key = (s: string) => windowsPath.test(base) ? s.toLowerCase() : s;
    if (!root || !key(value).startsWith(key(base + "/"))) return "";
    value = value.slice(base.length + 1);
  }
  const parts: string[] = [];
  for (const item of value.split("/")) {
    if (!item || item === ".") continue;
    if (item === "..") {
      if (!parts.length) return "";
      parts.pop();
    } else if (/^[a-zA-Z]:/.test(item)) return "";
    else parts.push(item);
  }
  return parts.join("/");
}

const pathKey = (path: string, root: string) => windowsPath.test(root.replace(/\\/g, "/")) ? path.toLowerCase() : path;

// plan-20261213-tool-arguments：消息流与活动面板可能在同一帧多次询问同一调用。
const parsed = new WeakMap<Tool, { source: unknown; info: ReturnType<typeof inspectArguments> & { plan: PlanStep[] } }>();
export function operationArguments(t: Tool) {
  const source = t.args || (t.summary && !compactArgument(t.summary) ? t.summary : "");
  const entry = parsed.get(t);
  if (entry && entry.source === source) return entry.info;
  const data = inspectArguments(planDisplayInput(source));
  const plan = data.rows.some((r) => /steps/i.test(r.label)) ? planFromTool(t) : [];
  const rows = plan.length && data.rows.length === 1 ? plan.map(({ step, status }) => ({
    label: status === "completed" ? "已完成" : status === "in_progress" ? "进行中" : "待执行", value: step,
  })) : data.rows;
  const info = { ...data, rows, plan };
  parsed.set(t, { source, info });
  return info;
}

export function operationKind(t: Tool): ToolKind {
  if (t.kind && t.kind !== "other") return t.kind;
  const name = (t.name || "").replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  if (/^(?:fs_write|write|edit|multi_edit|apply_patch|edit_file|file_?change|multi_file_edit|editor_apply_diff|write_(?:to_)?file|(?:multi_)?replace_file_content|编辑文件|写入文件)$/.test(name)) return "write";
  if (/^(?:read|read_file|view_file|fs_read|read_file_range|读取文件)$/.test(name)) return "read";
  if (/^(?:terminal_exec|command_?execution|run_command|shell|bash|执行命令)$/.test(name)) return "command";
  if (/^(?:grep_search|find_by_name|list_dir|fs_grep|fs_list|搜索内容|浏览目录)$/.test(name)) return "search";
  return operationArguments(t).command ? "command" : "other";
}

const absoluteSource = (v: string) => /^(?:[a-zA-Z]:[\\/]|\/|\\\\)/.test(v.trim());

export function operationPaths(t: Tool, root = "", requireAbsolute = false): string[] {
  const kind = operationKind(t);
  if (kind !== "write" && kind !== "read") return [];
  const found = new Map<string, string>();
  const add = (value: unknown) => {
    if (typeof value !== "string" || (requireAbsolute && !absoluteSource(value))) return;
    const path = projectFile(value, root);
    if (path) found.set(pathKey(path, root), path);
  };
  add(t.path);
  operationArguments(t).paths.forEach(add);
  if (kind === "write") {
    t.diff_stats?.forEach((item) => add(item.path));
    for (const m of (t.diff ?? "").matchAll(/^(?:\+\+\+ b\/|--- a\/|\*\*\* (?:Add|Update|Delete) File: )([^\r\n\t]+)/gm)) add(m[1]);
  }
  return [...found.values()];
}

/** 参数预览不是行标题。项目外路径可读但不得变成可点击的项目文件。 */
export function operationSummary(t: Tool, root = "", paths = operationPaths(t, root)): string {
  const info = operationArguments(t);
  const kind = operationKind(t);
  const summary = compactArgument(t.summary);
  if (info.plan.length) return "执行计划 · " + info.plan.filter((s) => s.status === "completed").length + " / " + info.plan.length;
  if (kind === "write" || kind === "read") {
    if (paths.length > 1) return paths[0] + " 等 " + paths.length + " 个文件";
    if (paths.length === 1) return paths[0];
    const external = compactArgument(t.path) || compactArgument(info.paths[0]);
    if (external) return external.split(/[\\/]/).pop() || external;
  }
  const value = kind === "command" ? info.command || info.argv : info.query || info.command;
  return compactArgument(value) || summary || compactArgument(info.text)
    || (info.partial ? (t.state === "running" ? "正在接收参数…" : "参数预览不完整")
      : info.rows.length ? info.rows.length + " 个参数" : "");
}

// 子代理按独立会话提供写入证据；只参与上级成员的文件汇总，不在主时间线上重复执行工具。
function* writesOf(job: Job, root: string) {
  for (const tool of job.tools) {
    if (operationKind(tool) === "write") yield { tool, paths: operationPaths(tool, root) };
  }
  // 子会话可有独立 cwd；没有 cwd 证据时，不能把相对路径归入上级工程。
  for (const child of job.subagents ?? []) for (const tool of child.tools ?? []) {
    if (operationKind(tool) === "write") yield { tool, paths: operationPaths(tool, root, true) };
  }
}

export function changedByJob(job: Job, root = "") {
  const known = new Map<string, string>();
  const incomplete = new Set<string>();
  for (const item of job.file_changes ?? []) {
    const path = projectFile(item.path, root);
    if (path) known.set(pathKey(path, root), path);
  }
  // plan-20261213-collab-flow-overhaul：空清单是零净变更，不能用工具历史补回已撤销的文件。
  if (Array.isArray(job.file_changes)) return [...known.values()];
  for (const { tool: t, paths } of writesOf(job, root)) {
    for (const path of paths) {
      const key = pathKey(path, root);
      if (t.state === "done") known.set(key, path);
      else incomplete.add(key);
    }
  }
  const files = [...(job.files ?? []), ...(job.subagents?.flatMap((child) => child.files?.filter(absoluteSource) ?? []) ?? [])];
  for (const raw of files) {
    const path = projectFile(raw, root);
    const key = pathKey(path, root);
    if (path && !incomplete.has(key)) known.set(key, path);
  }
  return [...known.values()];
}

/** plan-20261213-collab-flow-overhaul：变更卡片仅在单个成员进入完成态后展示，运行中/排队中不提前闪现。 */
export function shouldShowJobChanges(job: Job): boolean {
  return job.state === "done";
}

type ReportedChange = {
  path: string;
  action: "modified" | "added" | "deleted";
  additions?: number;
  deletions?: number;
  patch?: string;
};

function parseVerifiedPatch(patch: string, path: string, root: string): Pick<ReportedChange, "action" | "additions" | "deletions" | "patch"> | null {
  if (!/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(patch) || (patch.match(/^diff --git /gm)?.length ?? 0) > 1) return null;
  const lines = patch.split(/\r?\n/);
  const first = lines.findIndex((line) => line.startsWith("@@ "));
  const header = lines.slice(0, first);
  const oldPath = header.find((line) => line.startsWith("--- "))?.slice(4).split("\t")[0];
  const newPath = header.find((line) => line.startsWith("+++ "))?.slice(4).split("\t")[0];
  const matches = [oldPath, newPath].every((p) => !p || p === "/dev/null" ||
    pathKey(projectFile(p.replace(/^[ab]\//, ""), root), root) === pathKey(path, root));
  if (!matches || first < 0) return null;
  let before = 0, after = 0, additions = 0, deletions = 0;
  for (let i = first; i < lines.length; i++) {
    const line = lines[i];
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      if (before || after) return null;
      before = Number(hunk[1] ?? 1);
      after = Number(hunk[2] ?? 1);
    } else if (line.startsWith("+")) { additions++; after--; }
    else if (line.startsWith("-")) { deletions++; before--; }
    else if (line.startsWith(" ")) { before--; after--; }
    else if (line && !line.startsWith("\\ ")) return null;
    if (before < 0 || after < 0) return null;
  }
  if (before || after) return null;
  const action: ReportedChange["action"] = oldPath === "/dev/null" ? "added" : newPath === "/dev/null" ? "deleted" : "modified";
  return { action, patch, additions, deletions };
}

/** plan-20261213-shared-flow → plan-20261213-collab-flow-overhaul：
 *  优先采用后端在成员完成态结算的权威 file_changes，兼容历史快照的写工具补丁推断。 */
export function jobChanges(job: Job, root: string): ReportedChange[] {
  if (Array.isArray(job.file_changes)) {
    const out: ReportedChange[] = [];
    const seen = new Set<string>();
    for (const item of job.file_changes) {
      const path = projectFile(item.path, root);
      if (!path) continue;
      const key = pathKey(path, root);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry: ReportedChange = {
        path,
        action: item.action === "added" || item.action === "deleted" ? item.action : "modified",
      };
      if (typeof item.additions === "number" && typeof item.deletions === "number") {
        entry.additions = item.additions;
        entry.deletions = item.deletions;
      }
      if (item.patch) {
        const verified = parseVerifiedPatch(item.patch, path, root);
        if (verified) entry.patch = verified.patch;
      }
      out.push(entry);
    }
    return out;
  }
  const evidence = new Map<string, Tool[]>();
  for (const { tool: t, paths } of writesOf(job, root)) {
    if (t.state !== "done") continue;
    for (const p of paths) {
      const key = pathKey(p, root);
      const calls = evidence.get(key) ?? [];
      calls.push(t);
      evidence.set(key, calls);
    }
  }
  return changedByJob(job, root).map((path) => {
    const calls = evidence.get(pathKey(path, root)) ?? [];
    const tool = calls.length === 1 ? calls[0] : undefined;
    const result: ReportedChange = { path, action: "modified" };
    if (tool?.diff && operationPaths(tool, root).length === 1) {
      const verified = parseVerifiedPatch(tool.diff, path, root);
      if (verified) return { path, ...verified };
    }
    if (tool?.change_stat && typeof tool.change_stat.additions === "number" && typeof tool.change_stat.deletions === "number") {
      return { ...result, additions: tool.change_stat.additions, deletions: tool.change_stat.deletions };
    }
    return result;
  });
}

/** 同一变更列表从消息行、卡片、审核按钮进入，始终保留文件切换上下文。 */
export function reviewContext(files: ReportedChange[], path: string, mode: "diff" | "content") {
  return {
    mode, paths: files.map((file) => file.path),
    patch: mode === "diff" ? files.find((file) => file.path === path)?.patch : undefined,
    patches: Object.fromEntries(files.flatMap((file) => file.patch ? [[file.path, file.patch]] : [])),
  };
}

export type FileChange = {
  path: string;
  agents: Agent[];
  git?: "冲突" | "新增" | "删除" | "重命名" | "修改" | "暂存";
  staged?: boolean;
};

/** Git 状态覆盖整个工作区，不能把会话开始前或别人写的文件归因到成员。 */
export function collectChanges(
  rows: readonly Round[], git: GitStatusOut | null, root: string, earlier: readonly FileChange[] = [],
): FileChange[] {
  const changes = new Map<string, FileChange>();
  function ensure(path: string): FileChange {
    const key = pathKey(path, root);
    const entry = changes.get(key) ?? { path, agents: [] };
    changes.set(key, entry);
    return entry;
  }
  for (let i = rows.length - 1; i >= 0; i--) {
    for (const job of rows[i].jobs) {
      for (const path of changedByJob(job, root)) {
        const change = ensure(path);
        if (!change.agents.includes(job.agent)) change.agents.push(job.agent);
      }
    }
  }
  // 之前的记录不包含 Git 归因，按原先倒序追加；每次合并都独立创建结果，不能污染历史缓存。
  for (const old of earlier) {
    const item = ensure(old.path);
    for (const agent of old.agents) if (!item.agents.includes(agent)) item.agents.push(agent);
  }
  if (git) for (const section of ["staged", "unstaged", "untracked", "conflicts"] as const) {
    for (const file of git[section] ?? []) {
      const path = projectFile(file.path, root);
      if (!path) continue;
      const item = ensure(path);
      // Windows 同一文件的大小写可能不同；差异面板要精确匹配 Git 返回的路径。
      item.path = path;
      item.staged = section === "staged";
      item.git = section === "conflicts" ? "冲突" : section === "untracked" ? "新增"
        : file.code === "D" ? "删除" : file.old_path ? "重命名" : item.staged ? "暂存" : "修改";
    }
  }
  return [...changes.values()];
}

export function operationTree(job: Job, roundId: number, root = "") {
  const raw = new Map<string, Tool>();
  const leaves: ToolLeaf[] = job.tools.map((t) => {
    const kind = operationKind(t);
    const paths = operationPaths(t, root);
    // 一次补丁含多个文件时不能按首个文件并到相邻编辑里。
    const path = paths.length === 1 ? paths[0] : "";
    const callKey = "collab:" + roundId + ":" + job.agent + ":" + t.key;
    raw.set(callKey, t);
    const canonical: Partial<Record<ToolKind, string>> = {
      read: "fs_read", write: "editor_apply_diff", command: "terminal_exec",
      search: /list|目录/.test(t.name) ? "fs_list" : "fs_grep", web: "web_search", agent: "spawn_subagent",
    };
    const { plan } = operationArguments(t);
    const name = plan.length ? "todo_write" : canonical[kind] ?? normalizeToolName(t.name || "工具");
    const summary = operationSummary(t, root, paths);
    const args = plan.length ? { todos: plan.map(({ step, status }) => ({ content: step, status })) }
      : path ? { path } : kind === "command" ? { command: summary } : { query: summary };
    const diff = t.diff || "";
    // plan-20261213-collab-flow-overhaul：长补丁按截断前的统计展示，不能按预览行数估算。
    const stat = t.change_stat ?? (path && t.diff_stats?.length === 1 ? t.diff_stats[0] : null);
    const statPath = stat?.path ? projectFile(stat.path, root) : "";
    const changeStat = t.state === "done" && stat && statPath
      ? { path: statPath, additions: stat.additions, deletions: stat.deletions }
      : kind === "write" && path && diff && !diff.endsWith("…（已截断）") && t.state === "done"
        ? {
            path,
            additions: (diff.match(/^\+(?!\+\+ )/gm) ?? []).length,
            deletions: (diff.match(/^-(?!-- )/gm) ?? []).length,
          }
        : null;
    return {
      callKey, tool: name, args, threadId: null, turnId: null, image: null, agentName: job.agent,
      ok: t.state === "running" || t.state === "queued" ? null : t.state === "done",
      output: t.output || "", error: t.state === "failed" ? "调用失败" : null,
      durationMs: t.ended && t.started ? Math.max(0, t.ended - t.started) : null,
      exitNote: t.exit_note ?? null,
      returncode: t.returncode ?? null,
      changeStat,
    };
  });
  return { raw, nodes: clusterToolLeaves(leaves) };
}
