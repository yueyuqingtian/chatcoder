/**
 * plan-20261213-tool-arguments：旧快照保留的是参数预览，新调用也可能经过两次编码。
 * 只按协议封装和已知字段解包，绝不把编辑正文、命令工作目录当成文件变更。
 */
type Dict = Record<string, unknown>;
const record = (v: unknown): v is Dict => !!v && typeof v === "object" && !Array.isArray(v);
const folded = (key: string) => key.toLowerCase().replace(/[_\s-]/g, "");
const wrappers = new Set(["args", "arguments", "parameters", "params", "rawinput", "toolinput", "input", "function"]);
const targets = new Set(["path", "filepath", "targetfile", "absolutepath", "filename", "oldpath", "newpath", "destinationpath", "movepath", "destination", "file"]);
const lists = new Set(["files", "paths", "edits", "changes", "filechanges", "locations", "writepaths", "changedfiles", "changestat"]);
const jsonStart = /^\s*(?:\{(?:\s*["}]|\s*$)|\[\s*(?:["{[\]\d-]|$)|"\s*[\[{])/;
const secret = /(?:password|passwd|passphrase|secret|apikey|accesskey|privatekey|token|authorization|cookie)$/i;
const incomplete = "…（参数未完整返回）";

function mask(value: string) {
  return value.replace(/\b(bearer|basic)\s+[^\s"'&,;]+/gi, "$1 •••")
    .replace(/(\b(?:[\w-]{1,60}[_-])?(?:pass(?:word|wd|phrase)|secret|api[_-]?key|access[_-]?key|private[_-]?key|(?:access[_-]?|refresh[_-]?)?token|authorization|cookie)["']?\s*(?:[:=]\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s"';&,]+)/gi, "$1•••");
}

export function compactArgument(value: unknown) {
  if (typeof value !== "string" || value === incomplete || jsonStart.test(value)) return "";
  return mask(value.trim().split(/\r?\n/, 1)[0]).slice(0, 240);
}

const labels: Record<string, string> = {
  command: "命令", cmd: "命令", commandline: "命令", argv: "命令",
  path: "文件", targetfile: "目标文件", filepath: "文件", absolutepath: "文件", file: "文件",
  filename: "文件名", oldpath: "原路径", newpath: "新路径", destinationpath: "目标路径",
  cwd: "工作目录", workdir: "工作目录", workingdirectory: "工作目录", directorypath: "目录",
  directory: "目录", searchpath: "搜索范围", query: "关键词", searchquery: "关键词",
  pattern: "匹配模式", url: "网址", toolname: "工具", name: "名称", description: "说明",
  content: "内容", codecontent: "内容", replacementcontent: "替换内容", targetcontent: "原内容",
  startline: "起始行", endline: "结束行", edits: "编辑", changes: "变更", files: "文件",
  timeout: "超时", timeoutms: "超时（毫秒）", isbackground: "后台", input: "输入",
  blocking: "等待完成", waitmsbeforeasync: "等待（毫秒）", safetoautorun: "允许自动执行",
};

function clean(v: unknown, level = 0, unwrap = true): unknown {
  if (level > 10) return incomplete;
  if (typeof v === "string") {
    if (unwrap && jsonStart.test(v)) {
      try { return clean(JSON.parse(v), level + 1); } catch { return incomplete; }
    }
    return mask(v);
  }
  if (Array.isArray(v)) return v.map((x, i) => {
    const flag = v[i - 1];
    return typeof flag === "string" && flag.startsWith("-") && secret.test(folded(flag))
      ? "•••" : clean(x, level + 1, false);
  });
  if (record(v)) {
    return Object.fromEntries(Object.entries(v).map(([key, value]) => {
      const k = folded(key);
      return [key, secret.test(k) ? "•••" : clean(value, level + 1, wrappers.has(k))];
    }));
  }
  return v;
}

function valueText(value: unknown): string {
  if (value === true) return "是";
  if (value === false) return "否";
  if (Array.isArray(value)) return value.every((x) => typeof x === "string") ? value.join("、") : value.length + " 项";
  if (record(value)) return Object.keys(value).length + " 个字段";
  return value == null || value === "" ? "空" : String(value);
}

export function inspectArguments(input: unknown) {
  const value = clean(input);
  const fields = new Map<string, unknown>();
  const rows: { label: string; value: string }[] = [];
  const paths = new Set<string>();
  let partial = false;
  function visit(v: unknown, collect = true) {
    if (v === incomplete) { partial = true; return; }
    if (Array.isArray(v)) {
      for (const entry of v) {
        if (typeof entry === "string") paths.add(entry);
        else if (record(entry)) visit(entry, false);
      }
      return;
    }
    if (!record(v)) return;
    for (const [key, item] of Object.entries(v)) {
      const k = folded(key);
      if (wrappers.has(k) && (record(item) || Array.isArray(item) || item === incomplete)) {
        visit(item, collect);
        continue;
      }
      if (targets.has(k) && typeof item === "string") paths.add(item);
      if (lists.has(k)) visit(item, false);
      if (collect) {
        fields.set(k, item);
        const label = Object.hasOwn(labels, k) ? labels[k] : key;
        rows.push({ label, value: valueText(item) });
      }
    }
  }
  visit(value);
  const first = (...keys: string[]) => {
    for (const key of keys) {
      const candidate = fields.get(key);
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      if (Array.isArray(candidate) && candidate.every((x) => typeof x === "string")) return candidate.join(" ");
    }
    return "";
  };
  const text = typeof value === "string" && !partial ? value.trim() : "";
  const command = first("commandline", "command", "cmd", "argv");
  const query = first("query", "pattern", "searchquery", "url", "directorypath", "searchpath", "directory");
  const cwd = first("cwd", "workdir", "workingdirectory");
  const argv = Array.isArray(value) && value.every((x) => typeof x === "string") ? value.join(" ") : "";
  if (!rows.length && value != null && value !== "" && !partial && (!record(value) || Object.keys(value).length)) {
    rows.push({ label: Array.isArray(value) ? "项目" : "参数", value: valueText(value) });
  }
  return { value, rows, paths: [...paths], command, query, cwd, text, argv, partial };
}

export function regularToolArgs(args: unknown, tool: string): Dict {
  const base = record(args) ? args : {};
  const isCommand = /^(terminal_exec|shell_exec|run_command|Bash)$/.test(tool);
  const isFile = /^(fs_read|fs_write|editor_apply_diff|read_file_range|read_file|view_file|apply_patch|write_to_file|Read|Edit|Write)$/.test(tool);
  // 常规模式专用卡片（数据库、清单、微应用）保留原始业务结构。
  if (!isCommand && !isFile && !/^(fs_grep|fs_list|web_search|web_fetch)$/.test(tool)) return base;
  if (isFile && (typeof base.path === "string" || typeof base.file_path === "string")) return base;
  const info = inspectArguments(args);
  const projected: Dict = { ...base };
  if (isCommand) {
    projected.command = info.command || info.argv || info.text;
    if (info.cwd) projected.cwd = info.cwd;
  } else if (isFile && info.paths.length === 1) {
    projected.path = info.paths[0];
  } else if (info.query) projected.query = info.query;
  return projected;
}
