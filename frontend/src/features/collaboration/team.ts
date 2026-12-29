import {shallowRef,ref} from "vue";
import {api,collaborationHttp as http} from "../../../../client/src/api/client";
import type {Agent,CollabRole,Job,Member,Pending,Room,Round,Source} from "../../../../client/src/components/collaboration/model";
import {DEFAULTS,pickConfig,strategies,type CollabCapabilities,type Strategy} from "../../core/collaboration";
import type {NativeScope} from "../../native/scope";

export type Channel=Source&{account_id?:number};
export type Profile={agent:Agent;model:string;effort:string;access:"readonly"|"ask"|"suggest";variant?:string};
export type Person=Profile&{ref:string;member_id?:string;account_id?:number;name?:string;avatar:string;display_name:string;roles:string[];role_name:string;instructions:string;binding_revision?:string;context_epoch?:string};
export type Role=CollabRole&{defaults?:Profile};
export type Template={id:string;revision:number;name:string;members:Person[];lead_ref:string};
export type Roster=Pick<Template,"members"|"lead_ref">;
export type SetupDraft={
  workspace:number|null;project:number|null;projectPath?:string;title:string;team?:string;strategy?:Strategy;
  adjusting:boolean;saveAs:boolean;templateName:string;
  task?:string;resources?:import("./collabPresets").LaunchResources;
  launch?:{createKey:string;createId:string;sendKey?:string;sendId?:string;room?:TeamRoom;templateKey?:string;templateId?:string};
  changes:Map<string,{revision?:number;roster:Roster}>;
};
export type TeamRoom=Omit<Room,"members">&{contract_version:2;roster_rev:number;generation:string;lead_member_id:string;default_strategy:Strategy;members:(Person&Member&{member_id:string;binding_revision:string})[]};
export type Handoff={member_id:string;requested_rounds:number;eligible_rounds:number;included_rounds:number;handoff_max_chars:number;fixed_tokens:number;history_tokens:number;window:number;reason:string;entries:{round_id:number;author:string;original_chars:number;sent_chars:number}[]};
export type TeamTool=Job["tools"][number]&{ok?:boolean;seq?:number;ts?:number;duration_ms?:number;files?:string[]};
export type TeamProcess={tools:TeamTool[];timeline?:Job["timeline"];thinking?:string;started_seq?:number;completed_seq?:number;started_at?:number;ended_at?:number;started?:number;ended?:number;tool_count?:number;truncated?:boolean};
export type TeamJob=Omit<Job,'tools'>&TeamProcess&{exchange_id?:string;member_id:string;display_name:string;binding_revision:string;kind:"opinion"|"exchange"|"summary"|"planner"|"step";avatar:string;attempt:number;handoff?:Handoff;usage?:Record<string,number>};
export type TeamRound=Omit<Round,"jobs"|"mode"|"plan"|"pending">&{
  room_id?:number;jobs:TeamJob[];mode:Strategy;pending?:Pending&{job_id:string;member_id:string;display_name:string;attempt:number};
  plan?:{round_seq?:number;v2:boolean;strategy:Strategy;rev:number;state:string;used:number;reserved:number;limit_total:number;calls:number;reason:string;pause_reason?:string;error?:string;next_question?:string;last_seq:number;pending_count:number;lead_member_id:string;summary:string;target_member_ids:string[];steps:{title:string;agent:string;instructions:string;status:string}[]}
};
export type Exchange={round_seq?:number;process?:TeamProcess;seq:number;event_id:string;exchange_id:string;round_id:number;from_member_id:string;to_member_id:string;sender_name:string;recipient_name:string;text:string;chars:number;created:number;kind:"requested"|"answered"|"failed"};
export const modes=strategies.map(([value,label])=>({value,label}));
export const modeName=(s?:string)=>modes.find(o=>o.value===s)?.label??"协作";
export const rolePath="/collaboration/roles",teamPath="/collaboration/teams",roomPath="/collaboration/rooms";
export const unique=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,"0")).join("");
export function isV2(r?:Room):r is TeamRoom{return !!r&&"contract_version" in r&&r.contract_version===2;}
export const errorMessage=(e:unknown)=>e instanceof Error?e.message:"请求未确认，请刷新核对";
export function labelOf(m:Person,sources:Channel[]){
  const model=sources.find(s=>s.agent===m.agent)?.models.find(v=>v.id===m.model);
  return model?.name||m.name||m.model||"需要选择模型";
}
export function copyRoster(members:Person[],lead:string,keep=false):Roster{
  let lead_ref="";
  const items=members.map(m=>{
    const ref=keep?m.member_id!:unique();
    if((m.member_id||m.ref)===lead)lead_ref=ref;
    const {agent,model,effort,roles,avatar,display_name,role_name,instructions,access,variant}=m;
    return {agent,model,effort,roles:[...(roles||[])],avatar,display_name,role_name,instructions,access,variant,ref,
      ...(keep?{member_id:ref,account_id:m.account_id,name:m.name}:{})};
  });
  return {members:items,lead_ref:lead_ref||items[0]?.ref||""};
}
export function attachAccounts(roster:Roster,sources:Channel[]){
  return {...roster,members:roster.members.map(m=>{
    const src=sources.find(s=>s.agent===m.agent);
    if(!src?.models.some(o=>o.id===m.model))throw Error(m.display_name+" 的模型不可用，请重新选择或扫描");
    if(m.agent!=="codex")return m;
    if(!src.account_id)throw Error("请先登录 Codex 账号");
    if(m.account_id&&m.account_id!==src.account_id)throw Error("账号已变化，请编辑 "+m.display_name+" 并确认新的绑定");
    return {...m,account_id:src.account_id};
  })};
}
const intents=new WeakMap<NativeScope,{id:string}>();
// plan-co25-1 从团队菜单进入时直达模板库，后续常规设置入口仍打开协作偏好。
const settingsPages=new WeakMap<NativeScope,"teams"|"sources">();
export function openTeamSettings(scope:NativeScope,page:"teams"|"sources"){
  settingsPages.set(scope,page);
  scope.openSettings("collaboration");
}
export function takeTeamSettings(scope:NativeScope){
  const page=settingsPages.get(scope);
  settingsPages.delete(scope);
  return page;
}
export function startTeam(scope:NativeScope,id:string){intents.set(scope,{id});scope.navigate("collaboration");}
export function teamDirectory(scope:NativeScope,back?:SetupDraft){
  const teams=shallowRef<Template[]>([]),cap=shallowRef<CollabCapabilities>(),prefs=shallowRef(DEFAULTS);
  const start=intents.get(scope);intents.delete(scope);
  // plan-co25-1 从模板库明确发起新协作时，不能把刚才表单里的名称和成员带过去。
  const setup:{draft?:SetupDraft;capture?:()=>SetupDraft|undefined}={
    draft:!start&&back?.workspace===scope.projectId?back:undefined,
  };
  const intent=!!(start||setup.draft);
  const chosen=ref(start?.id),warning=ref(""),loaded=ref(false);
  let seq=0;
  async function reload(){
    const run=++seq;
    try{
      const [info,saved]=await Promise.allSettled([http.get<CollabCapabilities>("/collaboration/capabilities"),api.getGlobalSettings()]);
      if(run!==seq)return;
      // plan-co25-1 旧服务不支持能力查询时仍可读取展示偏好，避免历史会话退回默认值。
      if(saved.status==="fulfilled")prefs.value=pickConfig(saved.value);
      if(info.status==="rejected")throw info.reason;
      if(saved.status==="rejected")throw saved.reason;
      cap.value=info.value;
      const next=info.value.contract_version===2?await http.get<Template[]>(teamPath):[];
      if(run!==seq)return;
      teams.value=next;warning.value="";
    }catch(e){if(seq===run)warning.value=errorMessage(e);}
    finally{if(seq===run)loaded.value=true;}
  }
  void reload();
  return {teams,prefs,cap,chosen,warning,loaded,reload,intent,setup};
}
export {memberTargets} from "../../core/roomMentions";
