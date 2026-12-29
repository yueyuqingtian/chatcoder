import type { SubagentProfileDetail as Detail,SubagentProfileInput as Patch,SubagentProfileOut as Row,
  GlobalSettingsOut,GlobalSettingsIn } from "../../../client/src/api/client";
import type { SettingsModelPort, SettingModel } from "./settingsModels";

export type {Detail,Patch,Row};
export type TeamPreferences=Pick<GlobalSettingsOut,
  "subagent_enabled"|"subagent_explore_enabled"|"subagent_execute_enabled"|"max_concurrent_subagents">;
export interface TeamHost extends SettingsModelPort{
  list(signal:AbortSignal):Promise<Row[]>;
  detail(id:number,signal?:AbortSignal):Promise<Detail>;
  create(data:Patch&{name:string}):Promise<Detail>;
  update(id:number,data:Patch):Promise<Row>;
  remove(id:number):Promise<{ok:boolean}>;
  config(signal:AbortSignal):Promise<TeamPreferences>;
  save(data:Partial<GlobalSettingsIn>):Promise<GlobalSettingsOut>;
}

interface Entry{
  base:Detail;queued:Patch;sent?:Patch;pending?:Promise<void>;
  issue?:string;timer?:ReturnType<typeof setTimeout>;
}
const present=(patch:Patch)=>Object.keys(patch).length>0;
const mismatch="提交未确认。请重新读取此成员再保存，不会自动覆盖其他修改。";

export function limitCount(value:number){
  return Number.isFinite(value)?Math.max(1,Math.min(30,Math.round(value))):4;
}
export function sortedMembers(rows:Row[]){
  return rows.slice().sort((a,b)=>Number(b.builtin)-Number(a.builtin)||
    (a.builtin?Number(a.execution_mode==="agent")-Number(b.execution_mode==="agent"):0)||a.id-b.id);
}
export function modelPatch(member:Detail,models:SettingModel[],id:number|null):Patch{
  const model=models.find(m=>m.id===id);
  const effort=member.reasoning_effort;
  return {model_id:id,reasoning_effort:effort&&model?.reasoning_efforts?.includes(effort)?effort:null};
}

/** 每位成员独立串行处理。版本冲突时不重试；只允许显式合并服务器版本再保存。 */
export class MemberBook{
  #entries=new Map<number,Entry>();
  constructor(private host:Pick<TeamHost,"detail"|"update">,private redraw:(row?:Row)=>void){}
  seen(id:number){return this.#entries.has(id);}
  get(id:number){
    const entry=this.#entries.get(id);
    if(!entry)return;
    const draft={...entry.sent,...entry.queued};
    const member:Detail={...entry.base,...draft,display_name:draft.name??entry.base.display_name};
    return {member,issue:entry.issue,dirty:present(entry.queued),saving:!!entry.pending};
  }
  record(row:Detail){
    this.#entries.set(row.id,{base:row,queued:{}});
    this.redraw(row);
  }
  forget(id:number){this.#entries.delete(id);}
  patch(id:number,values:Patch,delay=false){
    const entry=this.#entries.get(id);
    if(!entry)return;
    Object.assign(entry.queued,values);
    clearTimeout(entry.timer);
    this.redraw();
    if(entry.issue)return;
    if(delay)entry.timer=setTimeout(()=>void this.flush(id),300);
    else void this.flush(id);
  }
  async flush(id:number,explicit=false):Promise<boolean>{
    const entry=this.#entries.get(id);
    if(!entry)return false;
    clearTimeout(entry.timer);
    if(entry.pending){
      await entry.pending;
      if(entry.issue)return false;
      return this.flush(id);
    }
    if(entry.issue&&!explicit)return false;
    if(!present(entry.queued))return !entry.issue;
    entry.issue=undefined;
    const values=entry.sent=entry.queued;
    entry.queued={};
    entry.pending=Promise.resolve().then(async()=>{
      try{
        const revision=entry.base.revision;
        const row=await this.host.update(id,{...values,revision});
        if(!row||row.id!==id||!Number.isSafeInteger(row.revision)||row.revision<=revision||
           (values.model_id!==undefined&&row.model_id!==values.model_id)||
           (values.reasoning_effort!==undefined&&row.reasoning_effort!==values.reasoning_effort))throw Error(mismatch);
        entry.base={...entry.base,...row,
          system_prompt:values.system_prompt===undefined?entry.base.system_prompt:values.system_prompt};
        if(values.execution_mode){
          try{entry.base=await this.host.detail(id);}
          catch{entry.issue="执行模式已保存，固定规则暂时无法读取。请重新加载详情。";}
        }
        this.redraw(entry.base);
      }catch{
        entry.queued={...values,...entry.queued};
        entry.issue=mismatch;
      }finally{
        entry.sent=undefined;
        entry.pending=undefined;
        this.redraw();
      }
    });
    this.redraw();
    await entry.pending;
    return !entry.issue;
  }
  async merge(id:number,signal:AbortSignal){
    const entry=this.#entries.get(id);
    if(!entry||entry.pending)return;
    const row=await this.host.detail(id,signal);
    if(signal.aborted||entry.pending||this.#entries.get(id)!==entry)return;
    if(row.id!==id||!Number.isSafeInteger(row.revision)||row.revision<entry.base.revision)throw Error(mismatch);
    entry.base=row;
    entry.issue=undefined;
    this.redraw(row);
  }
  async reset(id:number,scope:"all"|"prompt"){
    const entry=this.#entries.get(id);
    if(!entry||!await this.flush(id))throw Error();
    const row=await this.host.update(id,{reset:scope,revision:entry.base.revision});
    entry.base={...entry.base,...row,system_prompt:null};
    try{this.record(await this.host.detail(id));}
    catch{
      entry.issue="已还原。请重新加载详情以读取最新的配置。";
      this.redraw(row);
    }
  }
  close(){
    for(const id of this.#entries.keys())void this.flush(id);
  }
}
