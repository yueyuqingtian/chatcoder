/** @ 引用只核准用户选中的标识，禁止打开文件或读取对话内容。 */
import { nextTick,onBeforeUnmount } from "vue";
import type { ComposerRefOut } from "../../../client/src/api/client";
import type { NativeReference,NativeScope } from "./scope";
import { confirmChoice, type SessionChoice } from "../core/sessionReference";
import "./references.css";

export function referenceLabel(f: ComposerRefOut){
  if(f.kind==="dir"||f.kind==="file")return "@"+f.value+(f.kind==="dir"?"/":"");
  if(f.kind==="microapp")return "@"+f.label+(f.label!==f.value?" ("+f.value+")":"")+(f.version?" · "+f.version:"");
  if(f.kind==="session")return ["@"+f.label,f.project_label,(f as SessionChoice).archived?"已归档":"","#"+f.value].filter(Boolean).join(" · ");
  return "@"+(f.label||f.value);
}
const encoder=new TextEncoder();
const plain=(v:string,size:number)=>typeof v==="string"&&!!v.trim()&&!/[\x00-\x1f\x7f]/.test(v)&&encoder.encode(v).length<=size;
export type ReferenceTrigger = { value: string; start: number; end: number };
export type AtMatch = { query: string; start: number; end: number };
/** plan-20261229-at-mentions：查询仅取光标前，替换覆盖整个词，避免点击词中间后留下尾巴。 */
export function matchAtTrigger(value:string, caret:number):AtMatch|null {
  if(!Number.isInteger(caret)||caret<0||caret>value.length)return null;
  const before=value.slice(0,caret);
  const match=/@([^\s@]*)$/u.exec(before);
  if(!match || /[a-zA-Z0-9._%+@-]/.test(before[match.index-1]??"")
    || /(?:^|\s)[/$][^\s]*$/.test(before))return null;
  const tail=value.slice(caret).match(/^[\p{L}\p{N}_./\\-]*/u)?.[0]??"";
  return {query:match[1],start:match.index,end:caret+tail.length};
}
/** 仅清除选中的 `@token`，保留前后正文并返回新光标位置。 */
export function replaceAtToken(value: string, start: number, end: number): { text: string; caret: number } | null {
  if (typeof value !== "string" || !Number.isInteger(start) || !Number.isInteger(end)) return null;
  if (start < 0 || end > value.length || start >= end || value[start] !== "@") return null;
  if (/\s/.test(value.slice(start + 1, end))) return null;
  return { text: value.slice(0, start) + value.slice(end), caret: start };
}
/** 仅提取后端目录树已放行的相对文件路径，剥离 tree.path 前缀并跳过非法/隐藏路径。 */
export function collectTreeFilePaths(nodes: unknown, limit: number, rootPath?: unknown): string[] {
  const root = typeof rootPath === "string" && rootPath.trim()
    ? rootPath.replace(/\\/g, "/").replace(/\/+$/, "")
    : "";
  const prefix = root ? root + "/" : "";
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (out.length >= limit) return;
      if (!raw || typeof raw !== "object") continue;
      const node = raw as { type?: unknown; path?: unknown; children?: unknown };
      if (node.type === "file" && typeof node.path === "string") {
        const normalized = node.path.replace(/\\/g, "/");
        const rel = prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;
        const clean = referencePath(rel);
        if (clean && !seen.has(clean)) { seen.add(clean); out.push(clean); }
      }
      if (Array.isArray(node.children)) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}
export function referencePath(value: unknown) {
  if (typeof value !== "string" || !plain(value, 1024)) return;
  const parts = value.split(/[\\/]/);
  if(value.includes(":")||parts.some(part=>!part||/[ .]$/.test(part)||
    /^(\.git|\.env(?:\..*)?|id_rsa|id_ed25519|id_ecdsa|id_dsa|credentials(?:\.json)?|secrets\.json|.*\.(?:pem|key|pfx|p12|kdbx|jks))$/i.test(part)
    || (part.startsWith(".")&&!/^\.(?:github|vscode|claude|editorconfig|gitignore|gitattributes|prettierignore|eslintignore|(?:eslintrc|prettierrc)(?:\.(?:js|json|cjs|mjs|yaml|yml|toml))?|dockerignore|gitmodules|gitlab-ci\.yml)$/i.test(part))))return;
  return parts.join("/");
}
// A direct caller may add files/apps, but a bare session number is not a selected candidate.
const selectedSessionWriters = new WeakMap<NonNullable<NativeScope["addReference"]>,(item:SessionChoice|FileChoice)=>boolean>();
type FileChoice={kind:"file"|"dir";value:string;label:string};
export function addMentionFile(scope:NativeScope,file:FileChoice){
  return scope.addReference && selectedSessionWriters.get(scope.addReference)?.(file);
}
export function addSessionFromPage(scope:NativeScope, project:number, source:number|null,
    choice:SessionChoice, items:unknown): "stale"|"declined"|"added" {
  if(scope.projectId!==project||scope.sessionId!==source)return "stale";
  const checked=confirmChoice(items,project,source,choice);
  if(!checked)return "stale";
  const writer=scope.addReference&&selectedSessionWriters.get(scope.addReference);
  return writer?.(checked) ? "added" : "declined";
}
export function connectReferences(scope: NativeScope,read:()=>ComposerRefOut[],write:(refs:ComposerRefOut[])=>void){
  function add(item:NativeReference,fromCandidate=false){
    const en=scope.language==="en";
    function fail(msg:string){scope.notify(msg);return false;}
    if(!["home","chat"].includes(scope.route))return false;
    if(scope.projectId===null)return fail(en?"Choose a project first":"引用需要先选择项目");
    if(!item||!plain(item.label,512)||!plain(item.value,1024))
      return fail(en?"Invalid reference":"无效的引用");
    const {kind,value,label}=item;
    let selected:ComposerRefOut={kind,value,label};
    if(kind==="session"){
      if(!fromCandidate)return fail(en?"Choose a conversation from the search results.":"请从搜索结果中选择会话。");
      selected={...item};
      if(!/^[1-9]\d*$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)===scope.sessionId)return false;
    }else if(kind==="file"||kind==="dir"){
      const path=referencePath(value);
      if(!path || label!==value&&label!==path.split("/").at(-1))
        return fail(en?"Use a visible project-relative path":"只能引用项目内可见的相对路径");
      selected={kind,value:path,label:label===value?path:label};
    }else if(kind==="skill"||kind==="mcp"||kind==="plugin"){
      // 加号菜单中的技能、MCP 与插件只记录已安装项的稳定键，不读取正文或工具清单。
      if(!/^[a-zA-Z0-9_./:+@-]{1,240}$/.test(value))return fail(en?"Invalid extension reference":"无效的拓展引用");
      selected={kind,value,label};
    }else if(kind==="microapp"){
      const id=/^[a-zA-Z0-9_-][a-zA-Z0-9_.+-]{0,179}$/;
      if(!id.test(value)||typeof item.version!=="string"||!id.test(item.version))return false;
      selected={kind,value,label,version:item.version};
    }else if(kind==="ui-selection"){
      // plan-1223-parity-fixes-1：支持 present_ui 卡片「填入输入框」注入结构化方案选择引用。
      const detail = typeof item.detail === "string" && item.detail.trim() ? item.detail.slice(0, 12000) : undefined;
      selected = detail ? { kind, value, label, detail } : { kind, value, label };
    }else return fail(en?"This reference type is not available here.":"这里不支持这种引用类型。");
    const next=read().slice();
    const at=next.findIndex(r=>r.kind===selected.kind&&r.value===selected.value);
    if(at<0&&next.length>=16)return fail(en?"Up to 16 references":"最多添加 16 个引用");
    next[at<0?next.length:at]=selected;
    const maxBytes = next.some(r => r.kind === "ui-selection") ? 49152 : 16384;
    if(encoder.encode(JSON.stringify(next)).length>maxBytes)
      return fail(en?"Remove a reference to shorten the list":"引用过长，请减少条目");
    write(next);
    if(fromCandidate)return true;
    if(scope.full||document.querySelector(".wb-inspector-drawer"))scope.openPanel("");
    void nextTick(()=>window.dispatchEvent(new Event("chatcoder:focus-composer")));
    return true;
  }
  const direct=(item:NativeReference)=>add(item);
  selectedSessionWriters.set(direct,item=>add(item,true));
  scope.addReference=direct;
  onBeforeUnmount(()=>{
    selectedSessionWriters.delete(direct);
    if(scope.addReference===direct)scope.addReference=undefined;
  });
}


