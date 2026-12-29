/** 工具输入输出按同一轮的 call_key 配对；折叠时不序列化大体积参数或结果。 */
import type { MessageOut } from "@chatcoder/shared";
import { toolLabel } from "../../../client/src/components/chat/toolLabels";
import type { NativeTranscriptModel } from "./types";

type Data = Record<string,unknown>;
export type Group = {key:string; first?:MessageOut; reply?:MessageOut; extra?:Data};
export type ToolCluster = {kind:"write"|"actions";key:string;groups:Group[];path?:string};
export function isTool(msg:MessageOut) {
  return msg.msg_type==="tool_call" || msg.msg_type==="tool_result";
}
const WRAPPER_KEYS = ["arguments", "parameters", "params", "rawInput", "rawinput", "toolInput", "input", "args"];
const COMMAND_TOOLS = new Set(["terminal_exec", "bash", "shell", "shell_exec", "run_command", "execute_command", "exec_command", "ci_run"]);

function decodeJsonStr(raw: string): string {
  try { return JSON.parse(`"${raw}"`); } catch {
    return raw.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
  }
}

/** plan-1223-parity-fixes-1：从截断的 JSON 参数预览中提取可读字段，防止预览行退化为裸 JSON。 */
function extractPartialJsonFields(raw: string): Data {
  const out: Data = {};
  const keys = ["command", "commandLine", "command_line", "cmd", "path", "file_path", "filepath",
    "directory", "target_directory", "query", "pattern", "url", "title", "summary", "prompt"];
  for (const key of keys) {
    const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|…|$)`).exec(raw);
    if (m && m[1]) out[key] = decodeJsonStr(m[1]).replace(/…+$/, "");
  }
  return out;
}

export function data(v:unknown): Data {
  if (typeof v==="string") {
    const s=v.trim();
    if (s.startsWith("{") && s.endsWith("}")) {
      try {
        const parsed=JSON.parse(s);
        if (parsed && typeof parsed==="object" && !Array.isArray(parsed)) return parsed as Data;
      } catch { /* 非 JSON 文本忽略 */ }
    }
    return {};
  }
  return !!v && typeof v==="object" && !Array.isArray(v) ? v as Data : {};
}

/** 解包双层编码 JSON、常见协议包装键以及截断 JSON 预览，统一返回结构化入参对象。 */
export function extractArgs(v: unknown, depth = 0): Data {
  if (depth > 3 || v == null) return {};
  if (typeof v === "string") {
    const s = v.trim();
    if (!s) return {};
    try {
      const parsed: unknown = JSON.parse(s);
      if (typeof parsed === "string") return extractArgs(parsed, depth + 1);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return extractArgs(parsed, depth + 1);
    } catch {
      if (s.startsWith("{")) return extractPartialJsonFields(s);
    }
    return {};
  }
  if (typeof v !== "object" || Array.isArray(v)) return {};
  const obj = v as Data;
  if (typeof obj._raw === "string" && Object.keys(obj).length === 1) {
    return extractPartialJsonFields(obj._raw.trim());
  }
  const hasDirect = ["command", "cmd", "commandLine", "command_line", "argv", "path", "file_path",
    "filepath", "directory", "target_directory", "query", "pattern", "url", "todos", "questions", "agent_id"]
    .some(k => obj[k] !== undefined);
  if (!hasDirect) {
    for (const wk of WRAPPER_KEYS) {
      if (obj[wk] !== undefined) {
        const inner = extractArgs(obj[wk], depth + 1);
        if (Object.keys(inner).length) return inner;
      }
    }
  }
  return obj;
}

export function extractCommand(args: Data): string {
  for (const key of ["command", "cmd", "commandLine", "command_line"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  if (Array.isArray(args.argv)) {
    const joined = args.argv.filter((x): x is string => typeof x === "string" && !!x.trim()).join(" ").trim();
    if (joined) return joined;
  }
  return "";
}

function previewTarget(name: string, args: Data, rawPreview: string): string {
  if (COMMAND_TOOLS.has(name)) {
    const cmd = extractCommand(args);
    if (cmd) return cmd.split(/\r?\n/).find(l => l.trim())?.trim() ?? "";
  }
  for (const key of ["path", "file_path", "filepath", "directory", "target_directory"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) {
      const clean = val.trim().replace(/\\/g, "/");
      return clean.split("/").filter(Boolean).at(-1) ?? clean;
    }
  }
  if (/^subagent_(?:question|report|completion)$/.test(name)) {
    const aid = typeof args.agent_id === "number" && args.agent_id > 0 ? `#${args.agent_id}` : "";
    const title = typeof args.title === "string" && args.title ? `「${args.title}」` : "";
    return [aid, title].filter(Boolean).join(" ");
  }
  const cmd = extractCommand(args);
  if (cmd) return cmd.split(/\r?\n/).find(l => l.trim())?.trim() ?? "";
  for (const key of ["query", "pattern", "url", "title", "summary", "prompt", "text", "keys", "ref", "selector"]) {
    const val = args[key];
    if (typeof val === "string" && val.trim()) return val.trim().split(/\r?\n/)[0].trim();
  }
  if (name === "browser_scroll") {
    const to = text(args.to);
    if (to) return to === "top" ? "到顶部" : "到底部";
    const dir = ({ up: "向上", down: "向下", left: "向左", right: "向右" } as Record<string, string>)[text(args.direction)];
    if (dir) return dir;
  }
  const trimmed = rawPreview.trim();
  // 严禁把原始 JSON 入参直接拼进预览行。
  if (trimmed && !/^\s*[\{\[]/.test(trimmed)) return trimmed.split(/\r?\n/)[0].trim();
  return "";
}
/** plan-retry-ui-23：统一提取主会话、普通子代理与工作流子代理工具调用的可读合并预览文案。 */
export function formatToolPreview(group: Group, en: boolean): string {
  const name = tool(group);
  if (!name) return "";
  const verb = toolVerb(name,en);
  const firstContent = data(group.first?.content);
  const extraContent = data(group.extra);
  const replyContent = data(group.reply?.content);
  const parsed = extractArgs(firstContent.args ?? firstContent.arguments ?? extraContent.args ?? replyContent.args ?? firstContent.args_preview ?? extraContent.args_preview);
  const rawPrev = text(firstContent.args_preview ?? extraContent.args_preview);
  const target = previewTarget(name, parsed, rawPrev);
  return [verb, target].filter(Boolean).join(" ").trim().slice(0, 160);
}
export function text(v:unknown) { return typeof v==="string" ? v : ""; }
export function print(value:unknown) {
  if (typeof value==="string") return value;
  try { return JSON.stringify(value,null,2) || ""; } catch { return ""; }
}
const reads=new Set(["fs_read","read_file","Read","read"]);
export const labels:Record<string,[string,string]>={
  fs_read:["读取","Read"], fs_write:["写入","Write"], fs_edit:["编辑","Edit"],
  editor_apply_diff:["局部编辑","Edit diff"], multi_edit:["批量编辑","Multi edit"],
  fs_list:["列出目录","List directory"], fs_glob:["查找文件","Find files"], glob_files:["查找文件","Find files"],
  fs_grep:["搜索","Search"], grep:["搜索","Search"], codebase_search:["代码检索","Codebase search"],
  symbol_search:["符号搜索","Symbol search"], outline:["文件大纲","Outline"],
  bash:["执行命令","Command"], shell:["执行命令","Command"], terminal_exec:["执行命令","Command"],
  shell_exec:["执行命令","Command"], run_command:["执行命令","Command"], execute_command:["执行命令","Command"],
  exec_command:["执行命令","Command"],
  terminal_bg_status:["后台命令状态","Background job"], terminal_bg_kill:["终止后台命令","Kill job"],
  ci_run:["运行检查","Run check"], search:["搜索","Search"],
  git_status:["Git 状态","Git status"], git_diff:["Git 差异","Git diff"], git:["Git 操作","Git"],
  memory_search:["检索记忆","Search memory"], memory_write:["保存记忆","Save memory"],
  skill_view:["查看技能","View skill"], read_attachment:["读取附件","Read attachment"],
  read_session_context:["读取会话上下文","Session context"],
  web_fetch:["访问网页","Fetch URL"], web_search:["网页搜索","Web search"],
  present_ui:["交互卡片","Interactive UI"], suggest_next_task:["后续建议","Next task"],
  goal_complete:["目标完成","Goal complete"],
  spawn_subagent:["派发子代理","Spawn subagent"], collect_results:["汇总子代理","Collect subagents"],
  subagent_inspect:["查看子代理","Inspect subagent"], cancel_subagent:["取消子代理","Cancel subagent"],
  send_to_subagent:["通知子代理","Message subagent"], report_to_leader:["汇报主代理","Report to leader"],
  // plan-20261223-subagent-notice：子代理通知行的伪工具名（见 processBlocks 的通知改写）。
  subagent_question:["子代理提问","Subagent question"], subagent_report:["子代理进度上报","Subagent report"],
  subagent_completion:["子代理已结束","Subagent finished"],
  compaction_search:["检索原文","Search history"], desktop_watch_click:["跟踪点击","Watch and click"],
  desktop_zoom:["局部放大","Zoom"], desktop_observe:["观察屏幕","Observe"], desktop_drag:["拖拽","Drag"],
  desktop_launch:["启动应用","Launch"], compaction_index:["压缩索引","Compaction index"], compaction_view:["查看压缩块","Compaction view"],
  microapp_list:["微应用列表","Microapps"],
  todo_write:["更新清单","Update tasks"], apply_patch:["应用更改","Apply changes"],
};
// plan-core4-1228：旧版动词表尚未覆盖的原生工具也要给出具体动作，避免协作成员一律显示“调用”。
export function toolVerb(name:string,en:boolean){
  const verb=toolLabel(name).verb;
  if(Object.hasOwn(labels,name)&&(en||verb==="调用"))return labels[name][en?1:0];
  return verb;
}
export function tool(item:Group) {
  return text(item.first?.content?.tool ?? item.reply?.content?.tool ?? item.extra?.tool);
}
export function split(items:readonly MessageOut[],model:NativeTranscriptModel) {
  const groups:Group[]=[];
  const byKey = new Map<string,Group>();
  for (const msg of items) {
    const key=text(msg.content?.call_key);
    const previous=key ? byKey.get(key) : undefined;
    if (msg.msg_type==="tool_result" && previous && !previous.reply) {
      previous.reply=msg;
      continue;
    }
    const group:Group={key};
    if (msg.msg_type==="tool_call") group.first=msg;
    else group.reply=msg;
    groups.push(group);
    if (key) byKey.set(key,group);
  }
  if (!items.length) {
    for(const [key,extra] of Object.entries(model.toolEvents??{}).sort((a,b)=>
      Number(a[1]._arrival??0)-Number(b[1]._arrival??0)))groups.push({key,extra});
    for(const key of Object.keys(model.toolOutput??{})) {
      if (!Object.hasOwn(model.toolEvents??{},key)) groups.push({key});
    }
  }
  return groups;
}

const writeTools=new Set(["fs_write","fs_edit","write_file","edit_file","editor_apply_diff","multi_file_edit","multi_edit","apply_patch","Write","Edit"]);
function groupData(group:Group){
  const first=data(group.first?.content), reply=data(group.reply?.content??group.extra);
  return {name:tool(group),args:data(first.args??first.arguments??reply.args??reply.args_preview),reply};
}
function groupPath(group:Group){
  const {args,reply}=groupData(group), stat=data(reply.change_stat);
  for(const value of [args.path,args.file_path,args.filepath,args.directory,args.target_directory,stat.path])
    if(typeof value==="string"&&value.trim())return value.trim();
  return "";
}
function isWriteGroup(group:Group){
  const {name,reply}=groupData(group);
  return writeTools.has(name)||!!data(reply.change_stat).path;
}

/** 旧版工具树的轻量视图聚合。只合并折叠态标题，展开后仍保留每一条原始调用。 */
export function clusterToolGroups(groups:readonly Group[]):ToolCluster[]{
  const result:ToolCluster[]=[];
  let i=0;
  while(i<groups.length){
    const first=groups[i], write=isWriteGroup(first), path=groupPath(first);
    let end=i+1;
    if(write&&path){
      while(end<groups.length&&isWriteGroup(groups[end])&&groupPath(groups[end])===path)end++;
    }else if(!write){
      while(end<groups.length&&!isWriteGroup(groups[end]))end++;
    }
    const list=groups.slice(i,end) as Group[];
    result.push({kind:write?"write":"actions",key:"cluster:"+(String(first.first?.id??first.reply?.id??(first.key||i))),groups:list,path:path||undefined});
    i=end;
  }
  return result;
}
export function summary(groups:Group[], en:boolean) {
  if (groups.every(g=>reads.has(tool(g)))) return en
    ? "Read "+groups.length+(groups.length===1 ? " file":" files") : "读取 "+groups.length+" 个文件";
  if (groups.length===1) {
    const name=tool(groups[0]);
    if (Object.hasOwn(labels,name)) return labels[name][en?1:0];
    if (name) return name;
  }
  return en ? groups.length+(groups.length===1 ? " tool call":" tool calls") : groups.length+" 次工具调用";
}
export function failed(group:Group) { return (group.reply?.content?.ok ?? group.extra?.ok)===false; }

export { default as ToolGroup } from "./NativeToolGroup.vue";

const edits = new Set(["fs_write", "fs_edit", "write_file", "edit_file", "apply_patch", "Write", "Edit"]);
const databaseTools = new Set(["db_query", "db_execute", "db_ddl", "db_schema"]);
export function toolKind(groups: readonly Group[]) {
  return groups.some(group => edits.has(tool(group))) ? "edit" : "explore";
}
export function livePreview(groups: readonly Group[], model: NativeTranscriptModel) {
  if (!model.running) return "";
  const pending = groups.filter(item => !!item.extra && !item.reply && item.extra.ok === undefined &&
    item.extra?.duration_ms === undefined && item.extra?.returncode === undefined);
  const group = pending.at(-1);
  if (!group) return "";
  const preview = model.toolOutput && Object.hasOwn(model.toolOutput, group.key) ? model.toolOutput[group.key] : "";
  const line = preview.slice(-4096).trimEnd().split(/\r?\n/).at(-1)?.trim();
  const base = formatToolPreview(group, !!model.en);
  const current = line ? [base.split(" ")[0] || tool(group), line].filter(Boolean).join(" · ") : base;
  return (pending.length > 1 ? `新增 ${pending.length} 项 · 最近：${current}` : current).slice(0, 180);
}

const maxPreviewChars = 65536;
export function sqlTable(group: Group, output: unknown) {
  if (!databaseTools.has(tool(group)) || failed(group) || typeof output !== "string" ||
    output.length > maxPreviewChars || /⛔|被拒绝/.test(output)) return;
  const lines = output.split(/\r?\n/);
  const cells = (line: string) => {
    const row = line.trim();
    if (!/^\|.+\|$/.test(row)) return;
    return row.slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, "|"));
  };
  const start = lines.findIndex((line, i) => Boolean(cells(line)) && !!cells(lines[i + 1] ?? "")?.every(cell => /^:?-{3,}:?$/.test(cell)));
  if (start < 0) return;
  const columns = cells(lines[start]) ?? [];
  if (!columns.length || columns.length > 20 || cells(lines[start + 1])?.length !== columns.length) return;
  const rows: string[][] = [];
  let truncated = false;
  for (const line of lines.slice(start + 2)) {
    if (!line.trim().startsWith("|")) break;
    const row = cells(line);
    if (!row || row.length !== columns.length) return;
    if (rows.length < 30) rows.push(row);
    else truncated = true;
  }
  return { columns, rows, truncated };
}

export function patchPreview(group: Group, output: unknown) {
  if (!edits.has(tool(group)) || failed(group) || !group.reply ||
    typeof output !== "string" || output.length > maxPreviewChars) return;
  const lines = output.split(/\r?\n/);
  if (!/^--- .+/.test(lines[0] ?? "") || !/^\+\+\+ .+/.test(lines[1] ?? "") ||
    !/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(lines[2] ?? "")) return;
  return {
    truncated: lines.length > 120,
    lines: lines.slice(0, 120).map((line, index) => ({
      text: line,
      kind: index < 2 || line.startsWith("@@") ? "header"
        : line.startsWith("+") ? "add" : line.startsWith("-") ? "remove" : "context",
    })),
  };
}

