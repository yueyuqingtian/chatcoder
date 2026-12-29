import type {NativeScope} from "../native/scope";
import type {Project,Tree} from "./worktrees";

export type WorktreeDirectorySource={tree:Tree; parent:Project; stillListed:()=>boolean};
export type DirectoryOwner={project:number; session:number; root:string; parent:number; parentPath:string};
export type DirectoryEntry={name:string; path:string; kind:"dir"|"file"};
export type DirectoryView={trail:readonly string[];phase:"reading"|"ready"|"failed";entries:DirectoryEntry[]};

const MAX_ROWS=1000, MAX_BODY=1024*1024, MAX_PATH=2048;
const safeId=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>0;
const details=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);
function plainName(s:string){
  return !!s && s!=="." && s!==".." && !/[\x00-\x1f\x7f-\x9f<>:"|?*\\/\ufffd]/.test(s)
    && !/[ .]$/.test(s) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(s);
}
/** Conservative lexical conversion from registered Windows path to the existing Rust display format. */
function diskPath(value:unknown){
  if(typeof value!=="string"||value.length>MAX_PATH)return;
  const text=value.replace(/\\/g,"/").replace(/\/$/,"");
  if(!/^[a-z]:\//i.test(text)||!text.slice(3).split("/").every(plainName))return;
  return text;
}
function unique<T>(items:T[],check:(row:T)=>boolean){
  const found=items.filter(check);
  return found.length===1?found[0]:undefined;
}
export function formalWorktreeView(location:{protocol:string;host:string;pathname:string},nativeBridge:unknown){
  return location.protocol==="chatcoder-ui:"&&location.host==="workspace"&&location.pathname==="/index.html"&&
    typeof nativeBridge==="function";
}

/** A row observed leaving the visible page can never renew this opening. */
export function directoryRowWitness(current:()=>boolean){
  let live=true;
  return ()=>live&&(live=current());
}

const blocked="[inert],[hidden],[aria-hidden='true']";
function usable(el:HTMLElement){
  const doc=el.ownerDocument, win=doc.defaultView;
  if(!win||doc.visibilityState!=="visible"||!el.isConnected||el.closest(blocked)||!el.getClientRects().length)return false;
  const css=win.getComputedStyle(el);
  return css.display!=="none"&&css.visibility==="visible"&&css.pointerEvents!=="none";
}
function dialogFor(root:HTMLElement){
  return root.closest<HTMLElement>('[role="dialog"][aria-modal="true"]');
}
function onTop(root:HTMLElement,dialog:HTMLElement|null){
  if(!dialog||dialogFor(root)!==dialog||!usable(root)||!usable(dialog))return false;
  const doc=root.ownerDocument, win=doc.defaultView!;
  const rect=dialog.getBoundingClientRect(), left=Math.max(rect.left,0), right=Math.min(rect.right,win.innerWidth);
  const top=Math.max(rect.top,0),bottom=Math.min(rect.bottom,win.innerHeight);
  if(right<=left||bottom<=top)return false;
  const hit=doc.elementFromPoint((left+right)/2,(top+bottom)/2);
  return !!hit&&dialog.contains(hit);
}

/** Only a trusted activation of a real control in this exact modal may start a read. */
export function trustedDirectoryClick(event:MouseEvent,root:HTMLElement){
  const control=event.currentTarget,win=root.ownerDocument.defaultView;
  return !!win&&event.type==="click"&&event.isTrusted&&!event.defaultPrevented&&
    control instanceof win.HTMLElement&&root.contains(control)&&
    !control.matches(":disabled,[aria-disabled='true']")&&usable(control)&&onTop(root,dialogFor(root));
}

/** Observe only the live modal ancestry. A temporarily inert/hidden/reparented modal stays retired. */
export function observeDirectoryModal(root:HTMLElement,leave:()=>void){
  const doc=root.ownerDocument,win=doc.defaultView,dialog=dialogFor(root);
  if(!win||!dialog||!onTop(root,dialog))return;
  const chain:HTMLElement[]=[];
  for(let item:HTMLElement|null=root;item;item=item.parentElement)chain.push(item);
  const nodes=new Set<Node>(chain);
  let live=true;
  function interrupted(records:MutationRecord[]){
    return records.some(record=>record.type==="attributes"?
      ["inert","hidden","aria-hidden","open","role","aria-modal"].includes(record.attributeName||"")||
      (record.attributeName==="style"&&/(?:^|;)\s*(?:display:\s*none|visibility:\s*(?:hidden|collapse)|pointer-events:\s*none)\s*(?:!important\s*)?(?:;|$)/i.test(record.oldValue||"")):
      Array.from(record.removedNodes).some(node=>nodes.has(node)));
  }
  function visible(){
    return onTop(root,dialog)&&chain.every((item,i)=>item.parentElement===(chain[i+1]??null));
  }
  const changes=new win.MutationObserver(records=>{if(interrupted(records)||!visible())invalidate();});
  for(const item of chain)changes.observe(item,{childList:true,attributes:true,attributeOldValue:true,
    attributeFilter:["inert","hidden","aria-hidden","open","role","aria-modal","class","style"]});
  function check(){if(!visible())invalidate();}
  doc.addEventListener("visibilitychange",invalidate);
  doc.addEventListener("focusin",check);
  doc.addEventListener("scroll",check,true);
  win.addEventListener("pagehide",invalidate);
  win.addEventListener("blur",invalidate);
  win.addEventListener("resize",check);
  function dispose(){
    live=false;changes.disconnect();
    doc.removeEventListener("visibilitychange",invalidate);
    doc.removeEventListener("focusin",check);
    doc.removeEventListener("scroll",check,true);
    win!.removeEventListener("pagehide",invalidate);
    win!.removeEventListener("blur",invalidate);
    win!.removeEventListener("resize",check);
  }
  function invalidate(){
    if(!live)return;
    dispose();leave();
  }
  return {
    current(){
      if(live&&(interrupted(changes.takeRecords())||!visible()))invalidate();
      return live;
    },
    dispose,
  };
}

/** Resolve only the already selected main session and the actually loaded worktree row. */
export function directoryOwner(s:NativeScope,knownNative:boolean,source:WorktreeDirectorySource):DirectoryOwner|undefined{
  const {tree,parent}=source;
  if(!knownNative||s.profile?.isolated!==true||s.profile.checkModels!==true||s.loading||
    s.route!=="settings"||s.settingsTab!=="worktrees"||s.commands!==false||!source.stillListed()||
    !safeId(tree.id)||!safeId(parent.id)||tree.id===parent.id||s.projectId!==tree.id||!safeId(s.sessionId)||
    tree.parent_project_id!==parent.id||parent.archived!==false||parent.is_worktree!==false)return;
  const project=unique(s.projects,row=>row.id===tree.id);
  const registeredParent=unique(s.projects,row=>row.id===parent.id);
  const session=unique(s.sessions,row=>row.id===s.sessionId);
  const root=diskPath(tree.path), parentPath=diskPath(parent.path);
  if(!root||!parentPath||root.toLowerCase()===parentPath.toLowerCase()||
    !project||project.archived!==false||project.is_worktree!==true||project.parent_project_id!==parent.id||
    diskPath(project.path)!==root||diskPath(tree.parent_path)!==parentPath||
    !registeredParent||registeredParent.archived!==false||registeredParent.is_worktree!==false||
    diskPath(registeredParent.path)!==parentPath||!session||session.project_id!==tree.id||
    session.status!=="active"||session.side_parent_id!==null||session.side_kind!==null||
    session.fork_parent_id!==null||session.fork_info!==null||session.worktree_path!==null)return;
  return {project:tree.id,session:s.sessionId,root,parent:parent.id,parentPath};
}
export function sameDirectoryOwner(a:DirectoryOwner,b:DirectoryOwner|undefined){
  return !!b&&a.project===b.project&&a.session===b.session&&a.root===b.root&&
    a.parent===b.parent&&a.parentPath===b.parentPath;
}

/** The parent and every immediate child must echo exact spelling and direct containment. */
export function directoryEntries(value:unknown,parent:string):DirectoryEntry[]{
  if(diskPath(parent)!==parent||!details(value)||value.path!==parent||
     !Array.isArray(value.children)||value.children.length>MAX_ROWS)throw Error("目录回执未核对");
  const seen=new Set<string>(),result:DirectoryEntry[]=[];
  for(const item of value.children as unknown[]){
    if(!details(item)||typeof item.name!=="string"||!plainName(item.name)||item.name.startsWith(".")||
      (item.type!=="dir"&&item.type!=="file")||item.children!==null||
      item.path!==parent+"/"+item.name||item.path.length>MAX_PATH)throw Error("目录范围未核对");
    const nameKey=item.name.normalize("NFC").toLowerCase();
    if(seen.has(nameKey))throw Error("目录名称存在歧义");
    seen.add(nameKey);result.push({name:item.name,path:item.path,kind:item.type});
  }
  return result;
}

/** The already checked Rust host is the only lane. No fallback and no automatic replay. */
export async function requestDirectory(
  owner:DirectoryOwner,path:string,signal:AbortSignal,current:()=>boolean,
  base:()=>Promise<string>,send:typeof fetch,
):Promise<DirectoryEntry[]|undefined>{
  if(diskPath(path)!==path||(path!==owner.root&&!path.startsWith(owner.root+"/")))return;
  const target=await base();
  const port=/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/api$/.exec(target);
  if(!port||Number(port[1])>65535||signal.aborted||!current())return;
  const query=new URLSearchParams({source:"project",session_id:String(owner.session),
    project_id:String(owner.project),path,depth:"1",show_hidden:"false"});
  const response=await send(target+"/preview/children?"+query,{method:"GET",signal,redirect:"error",cache:"no-store"});
  if(!response.ok||!response.body||!(response.headers.get("content-type")||"").startsWith("application/json")){
    void response.body?.cancel().catch(()=>{});
    throw Error("目录不可用");
  }
  const reader=response.body.getReader(),decoder=new TextDecoder("utf-8",{fatal:true});
  let done=false,total=0,text="";
  try{
    while(!done){
      if(signal.aborted||!current())return;
      const next=await reader.read();
      done=next.done;
      if(next.value){
        total+=next.value.byteLength;
        if(total>MAX_BODY)throw Error("目录过大");
        text+=decoder.decode(next.value,{stream:true});
      }
    }
    if(signal.aborted||!current())return;
    return directoryEntries(JSON.parse(text+decoder.decode()),path);
  }finally{
    if(!done)void reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}
