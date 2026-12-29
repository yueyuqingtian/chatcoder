import {computed,nextTick,ref,shallowRef,watch} from "vue";

import {api} from "../../../client/src/api/client";
import {unavailable} from "./profile";
import type {NativeModel,NativeScope} from "./scope";

import "./turnOptions.css";

type Values={mode:string;approval:string;effort:string};
const empty=():Values=>({mode:"agent",approval:"ask",effort:""});
export const ordinary:Record<string,[string,string]>={agent:["智能体","Agent"],workflow:["工作流","Workflow"],plan:["计划","Plan"],readonly:["只读","Read only"]};
export const approvals:Record<string,[string,string]>={ask:["逐次询问","Ask"],auto:["自动审批","Auto"],full:["完全访问","Full access"]};
export const label=(map:Record<string,[string,string]>,id:string,en:boolean)=>Object.prototype.hasOwnProperty.call(map,id)?
  map[id][en?1:0]:id;

/** 与旧版 modeMeta.tsx 同口径：仅做显示层中文档名映射，API 原值绝不改写。 */
export const EFFORT_RANK:Record<string,number>={
  none:0,minimal:1,low:2,medium:3,high:4,xhigh:5,max:6,
};
export const EFFORT_LABEL:Record<string,string>={
  none:"关闭",minimal:"极简",low:"低",medium:"中",high:"高",xhigh:"超高",max:"最大",
};
export const EFFORT_LABEL_EN:Record<string,string>={
  none:"Off",minimal:"Minimal",low:"Low",medium:"Medium",high:"High",xhigh:"Extra high",max:"Max",
};
export function effortLabel(e:string|null|undefined,en=false):string{
  if(!e)return en?"Default":"默认";
  const map=en?EFFORT_LABEL_EN:EFFORT_LABEL;
  return Object.prototype.hasOwnProperty.call(map,e)?map[e]:e;
}
export function sortEfforts(efforts:string[]):string[]{
  return [...efforts].sort((a,b)=>(EFFORT_RANK[a]??99)-(EFFORT_RANK[b]??99));
}

/** 登录授权类供应商（与旧版 modelGroups.tsx 同源）。 */
export const OAUTH_FORMATS=new Set(["ta3","workbuddy","trae","kiro","antigravity"]);
const INDEPENDENT_RANK=Number.MAX_SAFE_INTEGER;
const AVATAR_HUES=[250,200,160,120,60,30,350,300];

export function providerRank(m:NativeModel):number{
  return m.provider_id==null?INDEPENDENT_RANK:(m.provider_sort_order??0);
}
export function providerAvatarHue(name:string):number{
  const clean=(name||"?").trim().toLowerCase();
  let h=0;
  for(let i=0;i<clean.length;i++)h=(h*31+clean.charCodeAt(i))>>>0;
  return AVATAR_HUES[h%AVATAR_HUES.length];
}
export function providerAvatarGlyph(name:string):string{
  const clean=(name||"?").trim();
  return (/^[\x00-\x7F]/.test(clean)?clean.slice(0,1).toUpperCase():clean.slice(0,1))||"?";
}

export interface ModelSelectableState{
  selectable:boolean;
  badge:string;
  reason:string;
}
export interface NativeModelGroup{
  key:string;
  name:string;
  models:NativeModel[];
  providerId:number|null;
  apiFormat:string|null;
  workbuddy:boolean;
  sortOrder:number;
  hasSelectable:boolean;
}

/** 真实可用性判定：禁用、供应商停用、TRAE 占位/不可用、未授权、不兼容均保持不可选并诚实标注。 */
export function modelSelectableState(
  scope:Pick<NativeScope,"profile"|"models"|"language">,
  m:NativeModel,
):ModelSelectableState{
  const en=scope.language==="en";
  if(!m.is_active){
    return {selectable:false,badge:en?"Disabled":"已停用",reason:en?"Model is disabled":"模型已停用"};
  }
  if(m.provider_active===false){
    return {selectable:false,badge:en?"Provider off":"供应商已禁用",reason:en?"Provider is disabled":"所属供应商已禁用"};
  }
  if(m.api_format==="trae"&&!m.trae_available){
    return {selectable:false,badge:en?"Unavailable":"不可用",reason:en?"TRAE placeholder or unavailable model":"TRAE 占位或当前不可用模型"};
  }
  const profile=scope.profile;
  if(profile){
    if(m.provider_authorized===true){
      const reason=unavailable(scope as NativeScope,m.id,"chat");
      if(reason)return {selectable:false,badge:en?"Unverified":"待核对",reason};
      return {selectable:true,badge:"",reason:""};
    }
    if(profile.checkModels&&m.desktop_compatible===false){
      const r=m.desktop_reason;
      const badge=r==="account_unavailable"?(en?"Check account":"核对账号"):r==="ta3_dispatch_unavailable"?(en?"No chat":"暂不支持对话"):
        r==="inactive"?(en?"Disabled":"已停用"):
        r==="unmatched"?(en?"Incompatible":"不兼容"):
        (en?"Unauthorized":"未授权");
      const fallback=r==="ta3_dispatch_unavailable"?(en?"TA3 chat dispatch is unavailable.":"TA3 当前暂不支持对话。"):
        r==="inactive"?(en?"Model or provider is disabled.":"模型或供应商已停用。"):
        r==="unmatched"?(en?"Incompatible with the authorized desktop service.":"此模型与桌面端已授权的服务不匹配。"):
        (en?"Not authorized by the desktop host.":"桌面端尚未授权此模型。");
      return {selectable:false,badge,reason:unavailable(scope as NativeScope,m.id,"chat")||fallback};
    }
    if(!profile.protocols.length){
      return {
        selectable:false,
        badge:en?"Unauthorized":"未授权",
        reason:unavailable(scope as NativeScope,m.id,"chat")||(en?"No authorized model is available.":"请在模型设置中授权发送，或启用本机模型服务。"),
      };
    }
  }else if(m.desktop_compatible===false){
    return {selectable:false,badge:en?"Incompatible":"不兼容",reason:en?"Incompatible with desktop host.":"当前桌面端暂不兼容。"};
  }
  return {selectable:true,badge:"",reason:""};
}

/** 仅依据模型真实字段生成能力标签；未知字段绝不显示为支持。 */
export function modelCapabilityLabels(m:NativeModel,en=false):string[]{
  const out:string[]=[];
  if(m.is_multimodal===true)out.push(en?"Vision":"视觉");
  if(typeof m.trae_max_context==="number"&&m.trae_max_context>0)out.push(en?"Long context":"长上下文");
  if(typeof m.trae_consumption_rate==="number"&&m.trae_consumption_rate>0)out.push((en?"Usage ×":"消耗×")+m.trae_consumption_rate);
  return out;
}

/** 供应商计费类别短标签：账号类为「账号」，其余为「API」，独立模型不标。 */
export function providerKindLabel(g:Pick<NativeModelGroup,"apiFormat">,en=false):string|null{
  if(g.apiFormat==null)return null;
  return OAUTH_FORMATS.has(g.apiFormat)?(en?"Account":"账号"):"API";
}

/** 按供应商分组（与旧版 buildModelGroups 同序）；当前选中模型即使停用/不可用也保留显示。 */
export function buildNativeModelGroups(
  scope:Pick<NativeScope,"profile"|"models"|"language">,
  models:NativeModel[],
  value:number|null,
):NativeModelGroup[]{
  const en=scope.language==="en";
  const map=new Map<string,NativeModelGroup>();
  for(const m of models){
    const isCurrent=m.id===value;
    if(!isCurrent&&!m.is_active)continue;
    if(!isCurrent&&m.provider_active===false)continue;
    if(!isCurrent&&m.api_format==="trae"&&!m.trae_available)continue;
    const rawName=m.provider_name||(en?"Standalone":"独立模型");
    const key=m.provider_id!=null?"id:"+m.provider_id:"name:"+rawName;
    if(!map.has(key)){
      map.set(key,{
        key,
        name:rawName,
        models:[],
        providerId:m.provider_id??null,
        apiFormat:m.provider_id!=null?m.api_format:null,
        workbuddy:m.api_format==="workbuddy",
        sortOrder:providerRank(m),
        hasSelectable:false,
      });
    }
    const group=map.get(key)!;
    group.models.push(m);
    if(modelSelectableState(scope,m).selectable)group.hasSelectable=true;
  }
  const counts=new Map<string,number>();
  for(const g of map.values())counts.set(g.name,(counts.get(g.name)??0)+1);
  const arr=[...map.values()].map(g=>({
    ...g,
    // 同名不同 id 的供应商加 id 后缀区分，避免浏览时混淆。
    name:(counts.get(g.name)??0)>1&&g.providerId!=null?g.name+" · #"+g.providerId:g.name,
    models:g.models.sort((a,b)=>a.name.localeCompare(b.name)||a.id-b.id),
  }));
  arr.sort((a,b)=>a.sortOrder-b.sortOrder||(a.providerId??0)-(b.providerId??0)||a.name.localeCompare(b.name));
  return arr;
}

export function useTurnOptions(scope:NativeScope){
  const owner=computed(()=>scope.sessions.find(v=>v.id===scope.sessionId));
  const home=shallowRef(empty()),saving=ref(false),opened=ref(false),fault=ref(""),consent=ref(false);
  const values=ref(empty());
  const efforts=computed(()=>sortEfforts([...new Set((scope.models.find(m=>m.id===scope.modelId)?.reasoning_efforts||[])
    .filter(v=>typeof v==="string"&&v.trim()))]));
  const current=computed<Values>(()=>{
    const v=owner.value;
    return v?{mode:v.permission_mode||"agent",approval:v.approval_mode||"ask",effort:v.reasoning_effort||""}:home.value;
  });
  const en=computed(()=>scope.language==="en");
  const elevated=computed(()=>values.value.approval!=="ask"&&values.value.approval!==current.value.approval);
  const locked=computed(()=>saving.value||elevated.value&&!consent.value);
  const caption=computed(()=>label(ordinary,current.value.mode,en.value));
  let saved:HTMLElement|null=null,epoch=0;
  function close(restore=true){
    if(saving.value)return;
    opened.value=false;
    const target=saved;saved=null;
    if(restore)void nextTick(()=>{if(!opened.value&&target?.isConnected)target.focus({preventScroll:true});});
  }
  watch(()=>[scope.sessionId,scope.projectId,scope.route],()=>{
    ++epoch;opened.value=false;saving.value=false;saved=null;
  },{flush:"sync"});
  watch(()=>values.value.approval,()=>{consent.value=false;});
  watch(()=>scope.sessionId,(id,old)=>{if(id!==old)home.value=empty();},{flush:"sync"});
  watch(()=>scope.projectId,()=>home.value=empty(),{flush:"sync"});
  watch(()=>scope.modelId,()=>{
    if(scope.sessionId===null)home.value={...home.value,effort:""};
  },{flush:"sync"});
  function open(e:MouseEvent){
    if(saving.value||scope.sessionId!==null&&!owner.value)return;
    saved=e.currentTarget instanceof HTMLElement?e.currentTarget:null;
    values.value={...current.value};fault.value="";consent.value=false;opened.value=true;
  }
  async function apply(){
    if(!opened.value||locked.value)return;
    const ticket=++epoch,id=scope.sessionId,before=current.value,after={...values.value};
    if(id===null){home.value=after;close();return;}
    const patch={
      ...(before.mode!==after.mode?{permission_mode:after.mode}:{}),
      ...(before.approval!==after.approval?{approval_mode:after.approval}:{}),
      ...(after.effort&&before.effort!==after.effort?{reasoning_effort:after.effort}:{}),
    };
    if(!Object.keys(patch).length){close();return;}
    saving.value=true;fault.value="";
    try{
      const receipt=await api.updateSession(id,patch);
      if(epoch!==ticket||id!==scope.sessionId)return;
      if(receipt.id!==id||Object.entries(patch).some(([k,v])=>receipt[k as keyof typeof patch]!==v))
        throw Error(en.value?"The server did not confirm these settings":"服务未确认所选设置，已保留原值");
      scope.sessions=scope.sessions.map(s=>s.id===id?{...s,...patch}:s);
      saving.value=false;close();
    }catch(e){if(epoch===ticket)fault.value=String(e instanceof Error?e.message:e).slice(0,240);}
    finally{if(epoch===ticket)saving.value=false;}
  }
  /** 思考深度滑块提交：仅在松手/点击/键盘定档时调用一次，并保持浮层打开。 */
  async function setEffort(effort:string){
    if(!efforts.value.includes(effort)||saving.value)return false;
    const id=scope.sessionId;
    if(id===null){
      home.value={...current.value,effort};
      values.value={...values.value,effort};
      return true;
    }
    if(owner.value?.id!==id||owner.value.status==="archived")return false;
    if(current.value.effort===effort)return true;
    const ticket=++epoch;
    saving.value=true;fault.value="";
    try{
      const receipt=await api.updateSession(id,{reasoning_effort:effort});
      if(epoch!==ticket||id!==scope.sessionId)return false;
      if(receipt.id!==id||receipt.reasoning_effort!==effort)
        throw Error(en.value?"Reasoning effort was not confirmed":"思考深度切换未获确认，已保留原值");
      scope.sessions=scope.sessions.map(s=>s.id===id?{...s,reasoning_effort:effort}:s);
      values.value={...values.value,effort};
      return true;
    }catch(e){
      if(epoch===ticket)fault.value=String(e instanceof Error?e.message:e).slice(0,240);
      return false;
    }finally{if(epoch===ticket)saving.value=false;}
  }
  async function setOrdinaryMode(mode: keyof typeof ordinary) {
    if (!Object.hasOwn(ordinary, mode) || saving.value || opened.value ||
      !["home", "chat"].includes(scope.route)) return false;
    if (current.value.mode === mode) return true;
    const id = scope.sessionId;
    if (id === null) {
      if (scope.route !== "home") return false;
      home.value = { ...current.value, mode };
      return true;
    }
    if (owner.value?.id !== id || owner.value.status === "archived") return false;
    const ticket = ++epoch;
    saving.value = true;
    try {
      const receipt = await api.updateSession(id, { permission_mode: mode });
      if (epoch !== ticket || id !== scope.sessionId) return false;
      if (receipt.id !== id || receipt.permission_mode !== mode)
        throw Error(en.value ? "Mode change was not confirmed" : "模式切换未获确认");
      scope.sessions = scope.sessions.map(s => s.id === id ? { ...s, permission_mode: mode } : s);
      return true;
    } catch (error) {
      if (epoch === ticket) scope.notify(String(error instanceof Error ? error.message : error).slice(0,240));
      return false;
    } finally {
      if (epoch === ticket) saving.value = false;
    }
  }
  async function setModel(modelId:number){
    const target=scope.models.find(m=>m.id===modelId);
    if(saving.value||opened.value||!target||!modelSelectableState(scope,target).selectable)return;
    const id=scope.sessionId;
    if(id===null){scope.modelId=modelId;return;}
    if(owner.value?.id!==id||owner.value.model_id===modelId&&scope.modelId===modelId)return;
    const ticket=++epoch;
    saving.value=true;
    try{
      const receipt=await api.updateSession(id,{model_id:modelId});
      if(epoch!==ticket||id!==scope.sessionId)return;
      if(receipt.id!==id||receipt.model_id!==modelId)throw Error(en.value?"Model selection was not saved":"模型选择未保存");
      scope.sessions=scope.sessions.map(s=>s.id===id?{...s,model_id:modelId}:s);
      scope.modelId=modelId;
    }catch(e){
      if(epoch===ticket)scope.notify(String(e instanceof Error?e.message:e).slice(0,240));
    }finally{if(epoch===ticket)saving.value=false;}
  }
  function workflow(){
    if(saving.value)return;
    saved=null;close();return setOrdinaryMode("workflow");
  }
  return {scope,current,saving,opened,fault,consent,values,efforts,caption,locked,elevated,en,open,close,apply,setEffort,setModel,setOrdinaryMode,workflow};
}
