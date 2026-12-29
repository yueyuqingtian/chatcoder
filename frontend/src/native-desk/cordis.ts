import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {confirmDialog} from "../design/confirmStore";
import type {DeskConnector} from "../core/deskConnector";
import type {DeskView} from "../installed/CordisInventory";
import {getCordisHostBridge} from "../ports/hostPort";

// 对齐旧桌面端的身份与回执约束；不加载第三方模块，不把 IPC 暴露给视图。
import type {CordisBridge as Bridge,CordisNote as Note,CordisOutcome as Outcome,DesktopPlugin} from "../ports/hostPort";
export type {DesktopPlugin} from "../ports/hostPort";

export const DSH_SOURCE = "第三方插件（DSH）";
const bounded = (x: unknown, n = 2000) => typeof x === "string" ? x.slice(0, n) : "";
const identity = (p: DesktopPlugin) => JSON.stringify([p.id, p.name, p.version, p.dir]);

function projectList(data: unknown) {
  if (!Array.isArray(data)) return;
  const ids = new Set<string>();
  const rows: DesktopPlugin[] = [];
  for (const raw of data) {
    if (!raw || typeof raw.id !== "string" || !raw.id || ids.has(raw.id) ||
        typeof raw.name !== "string" || !raw.name.trim() ||
        !["loading", "loaded", "failed", "disabled"].includes(raw.status)) return;
    ids.add(raw.id);
    const warnings = Array.isArray(raw.warnings)
      ? raw.warnings.slice(0, 20).map((x: unknown) => bounded(x)).filter(Boolean) : [];
    rows.push({
      id: raw.id, name: raw.name, dir: bounded(raw.dir), version: bounded(raw.version) || null,
      description: bounded(raw.description), error: bounded(raw.error) || null, status: raw.status,
      warnings, warningCount: warnings.length,
      hasClient: raw.hasClient === true, clientPlatform: bounded(raw.clientPlatform) || null,
    });
  }
  return rows;
}

type Intent = { kind: "reload" } | { kind: "install" } | { kind: "remove"; row: DesktopPlugin } |
  { kind: "toggle"; row: DesktopPlugin; next: boolean };
const notifications = new WeakMap<Bridge, Note[]>();

function verified(action: Intent, result: Outcome, rows: DesktopPlugin[]) {
  if (action.kind === "reload") return true;
  if (action.kind === "remove") {
    return !rows.some(row => row.name === action.row.name || row.id === action.row.id);
  }
  const expected = action.kind === "install" ? projectList([result.plugin])?.[0] : action.row;
  if (!expected?.dir) return false;
  const named = rows.filter(row => row.name === expected.name);
  if (named.length !== 1 || identity(named[0]) !== identity(expected)) return false;
  const status = named[0].status;
  if (action.kind === "toggle") return status === (action.next ? "loaded" : "disabled");
  return (status === "loaded" || status === "disabled") && status === expected.status;
}


export function cordisLibrary(term:()=>string,sections:()=>{id:string;label:string;open():void}[],connector:()=>DeskConnector){
  const bridge=getCordisHostBridge();
  const rows=shallowRef<DesktopPlugin[]>([]),details=shallowRef<DesktopPlugin>();
  const stage=ref<DeskView["stage"]>(bridge?.cordisStatus?"loading":"desktop");
  const notice=shallowRef<DeskView["notice"]>(null),notes=shallowRef<Note[]>(bridge?notifications.get(bridge)??[]:[]);
  const busy=ref(false);
  let seq=0,disposed=false,off:(()=>void)|undefined,cancel:(()=>void)|undefined;
  function update(data:unknown){
    const next=projectList(data);
    if(!next){stage.value="error";return false;}
    rows.value=next;stage.value="ready";
    if(details.value)details.value=next.find(row=>identity(row)===identity(details.value!));
    return true;
  }
  async function read(){
    if(!bridge?.cordisStatus||busy.value||disposed)return;
    const id=++seq;stage.value="loading";
    try{const reply=await bridge.cordisStatus();if(seq===id)update(reply);}
    catch{if(seq===id)stage.value="error";}
  }
  async function run(intent:Intent){
    if(!bridge||busy.value||disposed||stage.value!=="ready")return;
    if(intent.kind==="reload"&&!bridge.cordisReload)return;
    if("row" in intent){
      const same=rows.value.filter(v=>v.name===intent.row.name);
      if(same.length!==1||same[0]!==intent.row||!intent.row.dir||intent.row.status==="loading")return;
    }
    const caution=intent.kind==="install"?"仅安装你信任的桌面插件。插件可以运行本机代码，继续吗？":
      intent.kind==="toggle"&&intent.next?"启用「"+intent.row.name+"」并运行其本机代码？":
      intent.kind==="remove"?"卸载桌面插件「"+intent.row.name+"」？":intent.kind==="reload"?"重新加载全部桌面插件？":"";
    if(caution&&!(await confirmDialog({message:caution,danger:intent.kind==="remove"})))return;
    busy.value=true;notice.value=null;
    const id=++seq;
    try{
      const result:Outcome|undefined=intent.kind==="install"?await bridge.cordisInstall?.():
        intent.kind==="remove"?await bridge.cordisUninstall?.(intent.row.name):
        intent.kind==="toggle"?await bridge.cordisSetEnabled?.(intent.row.name,intent.next):
          {ok:true,plugins:await bridge.cordisReload?.()};
      if(disposed||result?.canceled)return;
      if(!result?.ok)throw Error();
      if(id===seq){
        const next=result.plugins??await bridge.cordisStatus?.();
        if(id===seq&&!update(next))throw Error();
      }
      if(disposed||stage.value!=="ready"||!verified(intent,result,rows.value))throw Error();
      notice.value={error:false,text:"桌面插件清单已更新。"};
    }catch{if(!disposed)notice.value={error:true,text:"插件状态未确认，请重新读取清单。"};}
    finally{busy.value=false;}
  }
  onMounted(()=>{
    if(!bridge?.cordisStatus)return;
    off=bridge.onCordisChanged?.(data=>{if(!disposed){seq++;update(data);}});
    cancel=bridge.onCordisNotify?.(event=>{
      if(disposed||!event)return;
      notes.value=[...notes.value.slice(-3),{plugin:bounded(event.plugin,80),message:bounded(event.message,320)}];
      notifications.set(bridge,notes.value);
    });
    void read();
  });
  onBeforeUnmount(()=>{disposed=true;seq++;off?.();cancel?.();});
  function one(id:string){return rows.value.find(r=>r.id===id);}
  function matches(){
    const query=term().trim().toLowerCase();
    return rows.value.filter(r=>(r.name+" "+r.description+" "+r.id+" dsh").toLowerCase().includes(query));
  }
  const view=computed<DeskView>(()=>({
      stage:stage.value,connector:connector(),matches:matches().map(({id,name,status,version,description,warningCount,hasClient})=>({id,name,status,version,description,warningCount,hasClient})),
      enabled:rows.value.filter(r=>r.status==="loaded").length,total:rows.value.length,query:term(),
      busy:busy.value,canInstall:!!bridge?.cordisInstall,canReload:!!bridge?.cordisReload,notice:notice.value,notifications:notes.value,
      reload:()=>void run({kind:"reload"}),retry:()=>void read(),install:()=>void run({kind:"install"}),
      details:id=>details.value=one(id),canSwitch:id=>!!bridge?.cordisSetEnabled&&!!one(id)?.dir&&one(id)?.status!=="loading"&&stage.value==="ready"&&
        rows.value.filter(r=>r.name===one(id)?.name).length===1,
      change(id,next){const row=one(id);if(row&&row.status!=="loading")void run({kind:"toggle",row,next});},
  }));
  const dialog=computed(()=>{
    const item=details.value;
    if(!item)return;
    return {item,canRemove:!!bridge?.cordisUninstall,removable:!busy.value&&!!item.dir&&item.status!=="loading"&&
      stage.value==="ready"&&rows.value.filter(r=>r.name===item.name).length===1,
      close:()=>{details.value=undefined;},remove:()=>void run({kind:"remove",row:item})};
  });
  return {rows,view,dialog,sections,read,matches,available:!!bridge?.cordisStatus};
}
