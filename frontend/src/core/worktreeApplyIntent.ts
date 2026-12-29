import type { WorktreeMergeDirection } from "@chatcoder/shared";

type ApplyFile=Readonly<{path:string;deleted:true}|{path:string;content:string}>;
export type WorktreeApplyLease=Readonly<{
  id:number;direction:WorktreeMergeDirection;repo:string;preview:unknown;requestedAt:number;
}>;
export type PreparedWorktreeApply=Readonly<{
  kind:"ready";id:number;
  body:Readonly<{files:readonly ApplyFile[];direction:WorktreeMergeDirection;repo:string;preview_id:string}>;
}>;
export type ApplyBlock="stale"|"no-ticket"|"empty"|"unsupported"|"selection"|"content"|"too-large";
export type WorktreeApplyIntent=PreparedWorktreeApply|Readonly<{kind:ApplyBlock}>;
export type WorktreeApplyReceipt=
  | Readonly<{kind:"committed";written:readonly string[]}>
  | Readonly<{kind:"no-commit"|"unknown"}>;

const expiry=15*60_000, maxFile=2*1024*1024, maxBatch=16*1024*1024, maxBody=17*1024*1024;
const utf8=new TextEncoder();
function object(v:unknown):v is Record<string,unknown>{
  return !!v&&typeof v==="object"&&!Array.isArray(v);
}
const byteLength=(v:string)=>utf8.encode(v).byteLength;
const nonScalar=/[\ud800-\udfff]/u;
const conflictLine=/(?:^|[\r\n])\ufeff*(?:<{7}|\|{7}|={7}|>{7})/u;
const device=/^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

function safePath(v:unknown):v is string{
  if(typeof v!=="string"||!v||v.length>800||byteLength(v)>800||nonScalar.test(v)||
      /[\x00-\x1f\x7f-\x9f\\:<>"|?*\ufffd\u202a-\u202e\u2066-\u2069]/u.test(v))return false;
  return v.split("/").every(p=>p&&p!=="."&&p!==".."&&!/[ .]$/u.test(p)&&
    !/^(?:\.git$|\.chatcoder$|\.env)/iu.test(p)&&!device.test(p)&&!/~\d+(?:\.|$)/u.test(p));
}

export type WorktreeApplyDrafts=Record<string,string>;
export function worktreeApplyDrafts():WorktreeApplyDrafts{
  return Object.create(null) as WorktreeApplyDrafts;
}
export function withWorktreeApplyDraft(draft:WorktreeApplyDrafts,path:string,text:string):WorktreeApplyDrafts{
  const next=Object.assign(worktreeApplyDrafts(),draft);
  next[path]=text;
  return next;
}
export function worktreeApplyDraftText(draft:WorktreeApplyDrafts,path:string,automatic:string){
  return Object.hasOwn(draft,path)?draft[path]:automatic;
}
export function worktreeApplySurfaceCurrent(beforeConfirm:number,now:number,laneCurrent:boolean){
  return beforeConfirm===now&&laneCurrent;
}

// Local expiry is only an early veto. The issuing host still owns eviction, freshness,
// filesystem checks and all authorization. An elapsed-clock handoff is not transferable.
export function worktreeApplyLeaseCurrent(lease:WorktreeApplyLease,now:number,current:boolean){
  return current&&Number.isFinite(now)&&Number.isFinite(lease.requestedAt)&&lease.requestedAt>=0&&
    now>=lease.requestedAt&&now-lease.requestedAt<expiry;
}

export function prepareWorktreeApply(lease:WorktreeApplyLease,selected:ReadonlySet<string>,
  drafts:unknown,now:number,current:boolean):WorktreeApplyIntent{
  const {id,direction,repo,preview}=lease;
  if(!worktreeApplyLeaseCurrent(lease,now,current)||!Number.isSafeInteger(id)||id<1||
      (direction!=="to_main"&&direction!=="from_main")||(repo!==""&&repo!=="."&&!safePath(repo)))return {kind:"stale"};
  if(!object(preview)||preview.ok!==true||preview.direction!==direction||Object.hasOwn(preview,"apply_disabled")||
      typeof preview.preview_id!=="string"||!/^[A-Za-z0-9_-]{43}$/u.test(preview.preview_id))return {kind:"no-ticket"};
  if(!Array.isArray(preview.files)||!object(drafts)||!(selected instanceof Set))return {kind:"unsupported"};
  if(!preview.files.length)return {kind:"empty"};
  if(preview.files.length>128||preview.has_conflict!==false)return {kind:"unsupported"};
  const rows:Record<string,unknown>[]=[];
  const paths=new Set<string>(),aliasKeys=new Set<string>();
  let pathBytes=0;
  for(const row of preview.files){
    if(!object(row)||!safePath(row.path)||row.conflict!==false||row.binary!==false||row.needs_manual!==false||
        (row.status!=="added"&&row.status!=="modified"&&row.status!=="deleted")||
        (row.has_auto_merge!==undefined&&row.has_auto_merge!==true))return {kind:"unsupported"};
    const key=row.path.normalize("NFC").toUpperCase().toLowerCase();
    if(aliasKeys.has(key)||paths.has(row.path))return {kind:"unsupported"};
    aliasKeys.add(key);paths.add(row.path);rows.push(row);
    pathBytes+=byteLength(row.path);
    if(pathBytes>12000)return {kind:"too-large"};
  }
  for(const key of aliasKeys){
    let slash=key.lastIndexOf("/");
    while(slash!==-1){
      if(aliasKeys.has(key.slice(0,slash)))return {kind:"unsupported"};
      slash=key.lastIndexOf("/",slash-1);
    }
  }
  if(Reflect.ownKeys(drafts).some(key=>typeof key!=="string"||!paths.has(key)))return {kind:"unsupported"};
  if(selected.size!==paths.size||Array.from(paths).some(path=>!selected.has(path)))return {kind:"selection"};

  let bytes=0;
  const files:ApplyFile[]=[];
  for(const row of rows){
    const path=row.path as string;
    if(row.status==="deleted"){
      if(row.merged!==null&&row.merged!==undefined)return {kind:"unsupported"};
      files.push(Object.freeze({path,deleted:true}));
      continue;
    }
    if(typeof row.merged!=="string")return {kind:"content"};
    const text=Object.hasOwn(drafts,path)?drafts[path]:row.merged;
    if(typeof text!=="string"||!text||text.includes("\0")||nonScalar.test(text)||conflictLine.test(text))return {kind:"content"};
    if(text.length>maxFile)return {kind:"too-large"};
    const size=byteLength(text);
    bytes+=size;
    if(size>maxFile||bytes>maxBatch)return {kind:"too-large"};
    files.push(Object.freeze({path,content:text}));
  }
  const body=Object.freeze({files:Object.freeze(files),direction,repo,preview_id:preview.preview_id});
  if(byteLength(JSON.stringify(body))>maxBody)return {kind:"too-large"};
  return Object.freeze({kind:"ready",id,body});
}

export function classifyWorktreeApplyReceipt(value:unknown,intent:PreparedWorktreeApply):WorktreeApplyReceipt{
  if(!object(value)||Reflect.ownKeys(value).length!==3||
      !["ok","committed","written"].every(key=>Object.hasOwn(value,key))||value.ok!==true||
      typeof value.committed!=="boolean"||!Array.isArray(value.written))return {kind:"unknown"};
  const {written,committed}=value;
  if(!committed)return {kind:written.length===0?"no-commit":"unknown"};
  if(!written.length||written.length>intent.body.files.length)return {kind:"unknown"};
  const expected=new Set(intent.body.files.map(file=>file.path)),seen=new Set<string>();
  for(const path of written){
    if(typeof path!=="string"||!expected.has(path)||seen.has(path))return {kind:"unknown"};
    seen.add(path);
  }
  return {kind:"committed",written:Object.freeze([...written])};
}
