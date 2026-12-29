import {ref,computed,shallowRef,shallowReactive,onMounted,onBeforeUnmount,watch} from "vue";
import {ApiError,api,type ModelOut,type ProviderOut} from "../../../client/src/api/client";
import type {Actions,Catalog,Item,Supplier} from "../models/contract";
import type {NativeScope} from "../native/scope";
import {get} from "../../../client/src/api/client.transport";
import {ackId,classifyProviderSaveError,receiptState,type RegistrationAttempt} from "./providerReceipt";
import {readableError} from "../core/errorMessage";

export const OAUTH_FORMATS = new Set(["ta3", "workbuddy", "trae", "kiro", "antigravity"]);
const REASONING_OPTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export const OAUTH_DEFAULT_BASE: Record<string, string> = {
  ta3: "https://newcoder-inner.yinhaiyun.com/ta3api",
  workbuddy: "https://copilot.tencent.com",
  trae: "https://trae-api-cn.mchost.guru",
  commandcode: "https://api.commandcode.ai",
  // plan-116-456：kiro 的 Base URL 存端点地址（默认为 us-east-1 区域端点；
  // 留空时后端也按区域自动推导，但显式存值界面与「测试连接」都更直观）
  kiro: "https://q.us-east-1.amazonaws.com",
  // antigravity 与 kiro 同为「端点覆盖」语义：留空时后端按默认网关地址推导
  antigravity: "https://daily-cloudcode-pa.googleapis.com",
};

const API_FORMAT_LABEL: Record<string, string> = {
  openai: "openai（兼容接口）",
  anthropic: "anthropic",
  commandcode: "commandcode",
  ta3: "ta3（Ta+3 牛码）",
  workbuddy: "workbuddy（腾讯 CodeBuddy）",
  trae: "trae（TRAE SOLO）",
  kiro: "kiro（AWS Kiro）",
  antigravity: "antigravity（Google Antigravity）",
};

/** 暂不对外开放的格式：trae 兼容性还没做好，先隐藏新增入口，避免用户建出用不了的供应商。
 *  标签仍保留在 API_FORMAT_LABEL，存量的 trae 供应商在详情里照常显示格式名。 */
const HIDDEN_API_FORMATS = new Set(["trae"]);

/** API 格式下拉选项：过滤隐藏项；但 current 本身是隐藏项时补回，
 *  否则存量 trae 供应商在详情里会退化成 placeholder。 */
const desktopFormats:Record<string,string>={
  kiro:API_FORMAT_LABEL.kiro,workbuddy:API_FORMAT_LABEL.workbuddy,ta3:API_FORMAT_LABEL.ta3,
  antigravity:API_FORMAT_LABEL.antigravity,trae:API_FORMAT_LABEL.trae,
  openai:API_FORMAT_LABEL.openai,anthropic:"Anthropic",ollama:"Ollama","openai-responses":"OpenAI Responses",gemini:"Gemini",commandcode:"CommandCode",
};
export function apiFormatOptions(current?: string,isolated=false,allowAccount=false,trae=false) {
  return Object.entries(isolated?{...desktopFormats,...API_FORMAT_LABEL}:API_FORMAT_LABEL)
    .filter(([v]) => !HIDDEN_API_FORMATS.has(v) || v === current || isolated&&trae&&v==="trae")
    .map(([v, label]) => ({ value: v, label,disabled:isolated&&(!Object.hasOwn(desktopFormats,v)||OAUTH_FORMATS.has(v)&&!allowAccount) }));
}

const CONTEXT_PRESETS: ReadonlyArray<{ label: string; value: number }> = [
  { label: "128K", value: 128000 },
  { label: "200K", value: 200000 },
  { label: "512K", value: 512000 },
  { label: "1M", value: 1000000 },
];
function supplier(p:ProviderOut):Supplier{
  const total=p.credential_count??0;
  const disabled=Math.max(0,total-(p.active_credential_count??total));
  const oauth=OAUTH_FORMATS.has(p.api_format);
  return {
    id:p.id,name:p.name,active:p.is_active,oauth,commandCode:p.api_format==="commandcode",
    formatLabel:API_FORMAT_LABEL[p.api_format]||p.api_format,
    status:!p.is_active?"off":oauth&&p.auth_status!=="logged_in"?"warn":"on",
    badge:total>1||disabled?total+(oauth?" 账号":" Key")+(disabled?" · "+disabled+" 停用":""):"",
  };
}
function item(m:ModelOut):Item{
  return {
    id:m.id,name:m.name,context:m.context_window,active:m.is_active,multimodal:m.is_multimodal,
    efforts:m.reasoning_efforts?.slice()||[],max:m.trae_max_context,rate:m.trae_consumption_rate,
    unavailable:m.api_format==="trae"&&m.trae_available===false,
  };
}
type ModelFields=Partial<Pick<ModelOut,"name"|"context_window"|"is_active"|"is_multimodal"|"reasoning_efforts">>;
type ModelCreation={owner:number;expect:ModelFields;before:ReadonlySet<number>;id?:number};
// The same workbench can unmount this settings page. Keep its uncertain writes
// separate from new drafts and from every other window/profile scope.
const creationsByScope=new WeakMap<NativeScope,Map<number,ModelCreation>>();
function matchesModel(row:ModelOut|undefined,expected:ModelFields):boolean{
  return !!row
    &&(expected.name===undefined||row.name===expected.name)
    &&(expected.context_window===undefined||row.context_window===expected.context_window)
    &&(expected.is_active===undefined||row.is_active===expected.is_active)
    &&(expected.is_multimodal===undefined||row.is_multimodal===expected.is_multimodal)
    &&(expected.reasoning_efforts===undefined||Array.isArray(row.reasoning_efforts)
      &&row.reasoning_efforts.length===expected.reasoning_efforts.length
      &&expected.reasoning_efforts.every((value,index)=>row.reasoning_efforts[index]===value));
}
function ordered(list:ProviderOut[],ids:number[]){
  const map=new Map(list.map(row=>[row.id,row]));
  if(list.length!==ids.length||new Set(ids).size!==list.length||ids.some(id=>!map.has(id)))return list;
  return ids.map(id=>map.get(id)!);
}

export function useModels(s:NativeScope){
  const providerRows=shallowRef<ProviderOut[]>([]),active=ref<number>(),rows=shallowRef<ModelOut[]>([]);
  const creations=creationsByScope.get(s)??shallowReactive(new Map<number,ModelCreation>());
  creationsByScope.set(s,creations);
  function changes(ticket:ModelCreation,keep:boolean){
    if(keep)creations.set(ticket.owner,ticket);
    else if(creations.get(ticket.owner)===ticket)creations.delete(ticket.owner);
  }
  const selected=computed(()=>providerRows.value.find(p=>p.id===active.value));
  const list=ref<Catalog["list"]>("loading"),loading=ref(false),failed=ref(false),saving=ref(false);
  const region=ref("us-east-1");
  const ta3Base=ref(OAUTH_DEFAULT_BASE.ta3);
  const ta3Sites=[{label:"内网 · newcoder-inner.yinhaiyun.com",value:OAUTH_DEFAULT_BASE.ta3},
    {label:"外网 · newcoder.yinhaiyun.com",value:"https://newcoder.yinhaiyun.com/ta3api"}];
  const slot=shallowRef<HTMLElement|null>(null),modal=ref(false),name=ref(""),format=ref("openai"),url=ref(""),key=ref("");
  const message=ref(""),editing=ref<number>(),receipt=shallowRef<RegistrationAttempt>();
  const confirmation=shallowRef<{title:string;message:string;id:number;run:()=>Promise<void>}>();
  function approve(){
    const action=confirmation.value;
    confirmation.value=undefined;
    if(action&&action.id===active.value&&!saving.value)void action.run();
  }
  const enabled=ref(true);
  const proxyMode=ref("inherit"),proxyUrl=ref("");
  const proxyOptions=[
    {value:"inherit",label:"跟随全局"},
    {value:"direct",label:"直连"},
    {value:"global",label:"系统代理"},
    {value:"custom",label:"自定义代理"},
  ];
  const notify=(msg:string)=>s.notify(msg);
  let listRead:AbortController|undefined,detailRead:AbortController|undefined,receiptRead:AbortController|undefined;
  let live=true;
  onBeforeUnmount(()=>{live=false;listRead?.abort();detailRead?.abort();receiptRead?.abort();key.value="";});
  async function detail(keepList=false){
    // plan-20261217-kernel：同一目录写回保留筛选、勾选与焦点；换供应商时必须立即清空。
    detailRead?.abort();failed.value=false;
    if(!keepList)rows.value=[];
    const id=active.value;
    if(id==null){loading.value=false;return;}
    loading.value=!keepList;
    const signal=(detailRead=new AbortController()).signal;
    try{const data=await api.listProviderModels(id,signal);if(!signal.aborted)rows.value=data;}
    catch{if(!signal.aborted)failed.value=true;}
    finally{if(!signal.aborted)loading.value=false;}
  }
  async function refresh(keepList=false){
    listRead?.abort();
    const controller=listRead=new AbortController();
    const signal=controller.signal;
    if(!keepList||list.value!=="ready")list.value="loading";
    try{
      const providers=await api.listProviders(signal);
      if(!live||signal.aborted||listRead!==controller)return;
      providerRows.value=providers;
      list.value="ready";
      if(!providers.some(p=>p.id===active.value))active.value=providers[0]?.id;
      else await detail(keepList===true);
    }catch{if(live&&!signal.aborted&&listRead===controller&&(!keepList||list.value!=="ready"))list.value="error";}
  }
  /** 仅直读刷新供应商列表与登录徽标，跳过设置缓存且不打断当前详情视图。 */
  async function syncStatus(providerId?:number){
    if(providerId!=null&&active.value!==providerId)return;
    listRead?.abort();
    const controller=listRead=new AbortController();
    const signal=controller.signal;
    try{
      const providers=await get<ProviderOut[]>("/providers",signal);
      if(!live||signal.aborted||listRead!==controller)return;
      providerRows.value=providers;
      list.value="ready";
      if(!providers.some(p=>p.id===active.value))active.value=providers[0]?.id;
    }catch{/* 徽标刷新失败不吞掉子组件状态，下次交互或手动刷新仍可重取 */}
  }
  watch(active,()=>{confirmation.value=undefined;void detail();},{flush:"sync"});
  onMounted(refresh);
  const view=computed<Catalog>(()=>({
    suppliers:providerRows.value.map(supplier),selected:selected.value?supplier(selected.value):null,
    independent:s.models.filter(m=>m.provider_id==null).map(({id,name,is_active})=>({id,name,active:is_active})),
    items:rows.value.map(item),list:list.value,loading:loading.value,failed:failed.value,
  }));
  function needsAccount(provider:ProviderOut){
    // OAuth 供应商允许改名、启停、编辑地址/备用地址/代理与删除；仅未开放密钥库时拦写操作
    return !!s.profile?.isolated&&!!provider.has_api_key&&!s.profile.keyStorage&&!OAUTH_FORMATS.has(provider.api_format);
  }
  function requireAccount(){
    s.notify("本机密钥保管库未就绪，请先检查系统保护存储。");
  }
  async function patchProvider(id:number,patch:Parameters<typeof api.updateProvider>[1],toastText?:string){
    const prev=providerRows.value;
    providerRows.value=prev.map(p=>p.id===id?{...p,...patch} as ProviderOut:p);
    try{
      const updated=await api.updateProvider(id,patch);
      if(!live)return false;
      providerRows.value=providerRows.value.map(p=>p.id===id?{...p,...updated}:p);
      if(toastText)notify(toastText);
      void s.reload();
      return true;
    }catch(err){
      if(live){
        providerRows.value=prev;
        notify(err instanceof ApiError?err.message:"保存供应商配置失败，请重试。");
      }
      return false;
    }
  }
  function configure(provider?:ProviderOut){
    if(saving.value)return;
    if(receipt.value&&!receipt.value.checked){modal.value=true;return;}
    if(provider&&needsAccount(provider)){requireAccount();return;}
    receipt.value=undefined;
    region.value="us-east-1";
    ta3Base.value=provider?.api_format==="ta3"&&provider.base_url?provider.base_url:OAUTH_DEFAULT_BASE.ta3;
    editing.value=provider?.id;format.value=provider?.api_format||"openai";name.value=provider?.name||"";
    enabled.value=provider?.is_active??true;
    proxyMode.value=provider?.proxy_mode||"inherit";
    proxyUrl.value=provider?.proxy_url||"";
    url.value=provider?.base_url||"";key.value=message.value="";modal.value=true;
  }
  async function saveProvider(){
    if(saving.value||receipt.value||list.value!=="ready"||!name.value.trim())return;
    if(!OAUTH_FORMATS.has(format.value)&&!url.value.trim()){message.value="请填写 Base URL。";return;}
    const fixed=!!s.profile?.isolated&&OAUTH_FORMATS.has(format.value);
    if(s.profile?.isolated&&(!Object.hasOwn(desktopFormats,format.value)||
        (editing.value!=null&&providerRows.value.some(p=>p.id===editing.value&&needsAccount(p))))){
      message.value="请核对协议，受保护或账号型供应商请先处理凭据。";
      return;
    }
    if(s.profile?.isolated&&key.value.length>0){
      if(editing.value!=null||fixed){
        key.value="";
        message.value="此处不支持直接保存密钥，请保存后在凭据或账号区域管理。";
        return;
      }
      if(!s.profile.keyStorage){
        message.value="本机密钥保管库不可用，无法保存初始密钥，请留空登记免密服务或检查系统保护存储。";
        return;
      }
      const trimmedKey=key.value.trim();
      if(!trimmedKey){
        message.value="初始 API Key 不能全为空白，不需要时请留空。";
        return;
      }
      if(new TextEncoder().encode(trimmedKey).length>4096||/[\u0000-\u001f\u007f-\u009f]/.test(trimmedKey)){
        message.value="初始 API Key 格式无效（不能包含控制字符或超过 4096 字节）。";
        return;
      }
    }
    const localKiro=!!s.profile?.isolated&&format.value==="kiro";
    if(localKiro&&editing.value==null&&(!s.profile?.keyStorage||!/^[a-z]{2}(?:-[a-z]+){1,2}-[1-9]$/.test(region.value.trim())||region.value.trim().length>32)){
      message.value="请为新供应商填写有效的 Kiro 区域，例如 us-east-1。";return;
    }
    if(fixed&&editing.value==null&&(!s.profile?.keyStorage||format.value==="trae"&&!s.profile.traeAccounts))return;
    if(s.profile?.isolated&&proxyMode.value==="custom"){
      try{
        const parsed=new URL(proxyUrl.value.trim());
        if(!["http:","https:"].includes(parsed.protocol)||parsed.username||parsed.password||
            parsed.search||parsed.hash||parsed.pathname!=="/")throw Error();
      }catch{message.value="请填写不含凭据和路径的 HTTP 或 HTTPS 代理地址。";return;}
    }
    saving.value=true;message.value="";
    try{
      const oauth=OAUTH_FORMATS.has(format.value),initialKey=!oauth&&key.value.trim()?key.value.trim():"";
      const data={
        name:name.value.trim(),base_url:localKiro&&editing.value==null?"https://q."+region.value.trim()+".amazonaws.com":fixed&&format.value==="ta3"?ta3Base.value.trim()||OAUTH_DEFAULT_BASE.ta3:
          fixed?url.value.trim()||OAUTH_DEFAULT_BASE[format.value]:url.value.trim()||OAUTH_DEFAULT_BASE[format.value]||"",
        ...(s.profile?.isolated?{proxy_mode:proxyMode.value,proxy_url:proxyMode.value==="custom"?proxyUrl.value.trim():""}:{}),
        api_format:format.value,is_active:enabled.value,...(initialKey?{api_key:initialKey}:{}),
      };
      const intent={name:data.name,is_active:data.is_active,api_format:data.api_format,base_url:data.base_url,
        proxy_mode:data.proxy_mode,proxy_url:data.proxy_url,requiresStoredKey:!!initialKey};
      const previousIds=new Set(providerRows.value.map(p=>p.id));
      const attempt:RegistrationAttempt={intent,existingId:editing.value,previousIds};
      let unconfirmedMessage="供应商保存未确认（未收到有效回执）。请先核对供应商列表，不要重复提交。";
      try{
        const saved=attempt.existingId==null?await api.createProvider(data):await api.updateProvider(attempt.existingId,data);
        if(!live)return;
        attempt.id=ackId(saved,attempt);
      }catch(error){
        if(!live)return;
        const classified=classifyProviderSaveError(
          error instanceof ApiError?{status:error.status,message:error.message}:undefined,
          !!initialKey,
        );
        if(classified.kind==="rejected"){
          // 明确未提交：保留表单草稿供用户修正，不进入只读未确认锁态。
          message.value=classified.message;
          return;
        }
        unconfirmedMessage=classified.message;
      }
      key.value="";
      if(attempt.id!=null){
        if(await readReceipt(attempt,false))return;
        unconfirmedMessage="已收到保存回执，但未能从供应商列表确认。请点击「核对供应商列表」，不要重复提交。";
      }
      if(!live)return;
      receipt.value=attempt;
      message.value=unconfirmedMessage;
    }finally{if(live)saving.value=false;}
  }

  async function readReceipt(attempt:RegistrationAttempt,manual:boolean){
    receiptRead?.abort();
    const controller=receiptRead=new AbortController();
    // 跳过短窗口 GET 合并，不采用写入之前已经发出的目录读取。
    const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(5000)]);
    try{
      const data=await get<ProviderOut[]>("/providers",signal);
      if(!live||receiptRead!==controller||signal.aborted)return false;
      const status=receiptState(data,attempt);
      if(status==="invalid")throw Error();
      // 先终止旧的读，再应用刚刚核验的目录。不要把新目录绑回未知 id。
      listRead?.abort();providerRows.value=data;list.value="ready";
      if(status==="confirmed"&&attempt.id!=null){
        const same=active.value===attempt.id;
        active.value=attempt.id;
        if(same)void detail(true);
        modal.value=false;receipt.value=undefined;
        void s.reload().catch(()=>{if(live)notify("供应商已保存，应用目录暂未刷新。");});
        return true;
      }
      if(!data.some(x=>x.id===active.value))active.value=data[0]?.id;
      if(manual&&receipt.value===attempt){
        receipt.value={...attempt,checked:true};
        message.value=status==="found"?
          "列表中已有匹配的供应商，但不能确认这次保存。请关闭后核对已有项。":
          "暂未找到匹配的供应商，不能确认这次保存。请先关闭并核对，避免重复登记。";
      }
    }catch{
      if(live&&receiptRead===controller&&manual&&receipt.value===attempt)
        message.value="暂不能确认这次保存：供应商列表读取失败，请稍后再核对。";
    }
    return false;
  }

  async function checkReceipt(){
    const attempt=receipt.value;
    if(!attempt||saving.value)return;
    saving.value=true;
    try{await readReceipt(attempt,true);}
    finally{if(live)saving.value=false;}
  }
  async function saveProviderField(owner:number,patch:{name?:string;is_active?:boolean}){
    if(!live||saving.value||active.value!==owner)return;
    saving.value=true;
    try{
      const response=await api.updateProvider(owner,patch);
      if(!live||active.value!==owner)return;
      listRead?.abort();
      const read=listRead=new AbortController();
      const current=()=>live&&active.value===owner&&listRead===read&&!read.signal.aborted;
      const updated=await get<ProviderOut[]>("/providers",read.signal,{verifyCurrent:current});
      if(!current())return;
      const readBack=updated.filter(row=>row.id===owner);
      const item=readBack[0];
      if(response.id!==owner||readBack.length!==1||!item
        ||(patch.name!==undefined&&item.name!==patch.name)
        ||(patch.is_active!==undefined&&item.is_active!==patch.is_active)){
        notify("刷新后未核对到该供应商的目标字段；请检查当前值。");
        return;
      }
      providerRows.value=updated;
      list.value="ready";
      notify(patch.name!==undefined?"已保存供应商名称。":"已保存供应商启停状态。");
      void s.reload().catch(()=>{});
    }catch(err){
      if(live&&active.value===owner)notify(err instanceof ApiError&&err.status>=400&&err.status<500
        ?err.message:"未能核对供应商保存结果，请先刷新。");
    }finally{if(live)saving.value=false;}
  }
  async function readModelsNow(owner:number){
    if(!live||active.value!==owner)return;
    detailRead?.abort();
    const read=detailRead=new AbortController();
    const current=()=>live&&active.value===owner&&!read.signal.aborted&&detailRead===read;
    const models=await get<ModelOut[]>("/providers/"+owner+"/models",read.signal,{verifyCurrent:current});
    if(!current())return;
    if(!Array.isArray(models)||models.some(row=>!row||!Number.isSafeInteger(row.id)||row.provider_id!==owner)
      ||new Set(models.map(row=>row.id)).size!==models.length)throw Error();
    rows.value=models;failed.value=false;loading.value=false;
    return models;
  }
  async function verifyNewModel(ticket:ModelCreation){
    const models=await readModelsNow(ticket.owner);
    if(!models||creations.get(ticket.owner)!==ticket)return false;
    const matched=models.filter(row=>(ticket.id===undefined?!ticket.before.has(row.id):row.id===ticket.id)
      &&matchesModel(row,ticket.expect));
    if(matched.length!==1){
      notify("仍未唯一核对到新增模型，不会重发。可先在目录检查是否已有同名模型。");
      return false;
    }
    changes(ticket,false);
    void s.reload().catch(()=>{});
    notify(ticket.id===undefined?"已在目录查到与本次配置一致的新增模型。":"已核对新增模型。");
    return true;
  }
  async function inspectCreation(owner:number){
    const ticket=creations.get(owner);
    if(!ticket||saving.value)return false;
    saving.value=true;
    try{return await verifyNewModel(ticket);}
    catch{if(live&&active.value===owner)notify("暂时无法读取模型目录，请稍后再核对，不会重发。");return false;}
    finally{if(live)saving.value=false;}
  }
  async function addModel(owner:number,data:Parameters<typeof api.createModel>[0]){
    if(creations.has(owner))return inspectCreation(owner);
    if(!live||saving.value||active.value!==owner)return false;
    saving.value=true;
    let ticket:ModelCreation|undefined;
    try{
      const rowsBefore=await readModelsNow(owner);
      if(!rowsBefore||!live||active.value!==owner)return false;
      ticket={owner,expect:data,before:new Set(rowsBefore.map(row=>row.id))};
      changes(ticket,true);
      let receipt:ModelOut;
      try{receipt=await api.createModel(data);}
      catch(err){
        if(err instanceof ApiError&&err.status>=400&&err.status<500&&err.status!==408){
          changes(ticket,false);
          if(live&&active.value===owner)notify(err.message);
          return false;
        }
        throw err;
      }
      if(receipt&&Number.isSafeInteger(receipt.id)&&receipt.id>0&&!ticket.before.has(receipt.id)&&receipt.provider_id===owner)ticket.id=receipt.id;
      if(!live||active.value!==owner)return false;
      return await verifyNewModel(ticket);
    }catch(err){
      // A known write rejection clears the hold. A GET failure after POST
      // acknowledgement doesn't: it is not evidence that the POST failed.
      if(live&&active.value===owner)notify(ticket
        ?readableError(err,"新增结果未确认。按钮仅重新核对目录，不会重发。")
        :readableError(err,"未读到写入前的模型列表，本次没有提交。"));
      return false;
    }finally{if(live)saving.value=false;}
  }
  // A rejected delete and a missing receipt are different. Never sign out the
  // account or resend a delete just to make the action appear successful.
  async function removeProviderConfirmed(provider:ProviderOut){
    if(!live||saving.value||active.value!==provider.id)return;
    saving.value=true;
    try{
      let acknowledged=false;
      try{acknowledged=(await api.deleteProvider(provider.id)).ok===true;}
      catch(err){
        if(err instanceof ApiError&&err.status>=400&&err.status<500&&err.status!==408){
          if(err.status!==404){
            if(live&&active.value===provider.id)notify(
              err.status===409&&provider.api_format==="ta3"&&err.message.includes("请先退出 Ta+3 登录")
                ?"该供应商仍保留 Ta+3 本机授权。请先在账号卡片点击「退出」，再删除供应商。"
                :err.message);
            return;
          }
        }
      }
      if(!live)return;
      listRead?.abort();
      const read=listRead=new AbortController();
      const current=()=>live&&!read.signal.aborted&&listRead===read;
      const providers=await get<ProviderOut[]>("/providers",read.signal,{verifyCurrent:current});
      if(!current())return;
      if(!Array.isArray(providers)||providers.some(row=>!row||!Number.isSafeInteger(row.id))
        ||new Set(providers.map(row=>row.id)).size!==providers.length)throw Error();
      providerRows.value=providers;
      list.value="ready";
      if(providers.some(row=>row.id===provider.id)){
        if(active.value===provider.id)notify("刷新后该供应商仍在列表中，本次没有确认删除。");
        return;
      }
      if(active.value===provider.id){
        active.value=providers[0]?.id;
        notify(acknowledged?"已删除供应商。":"已核对：该供应商已不在列表中。");
      }
      void s.reload().catch(()=>{});
    }catch(err){
      if(live&&active.value===provider.id)notify(readableError(err,"未能读取供应商列表核对删除结果。请先刷新确认，不要重复提交。"));
    }finally{if(live)saving.value=false;}
  }
  async function writeModels<T>(owner:number,label:string,run:()=>Promise<T>,
    matches:(receipt:T,models:ModelOut[])=>boolean,success?:string){
    if(!live||saving.value||active.value!==owner)return false;
    saving.value=true;
    try{
      const receipt=await run();
      if(!live||active.value!==owner)return false;
      const models=await readModelsNow(owner);
      if(!models)return false;
      void s.reload().catch(()=>{});
      if(!matches(receipt,models)){
        notify("已读取模型目录，但没有核对到「"+label+"」的完整结果。请先核对当前列表。");
        return false;
      }
      if(success)notify(success);
      return true;
    }catch(err){
      if(live&&active.value===owner)notify(err instanceof ApiError&&err.status>=400&&err.status<500&&err.status!==408
        ?err.message:"未能核对「"+label+"」的结果。请先刷新目录，避免重复提交。");
      return false;
    }finally{if(live)saving.value=false;}
  }
  const actions=computed<Actions>(()=>{
    const providers=providerRows.value,selected=providers.find(x=>x.id===active.value),waiting=loading.value;
    const pendingCreation=selected!==undefined&&creations.has(selected.id);
    const confirm=(title:string,message:string,run:()=>Promise<void>)=>{
      if(selected&&selected.id===active.value&&!saving.value)confirmation.value={title,message,run,id:selected.id};
    };
    return {
      connection:el=>slot.value=el,refresh,efforts:REASONING_OPTS,presets:CONTEXT_PRESETS,
      pendingCreation,verifyCreation:()=>selected?inspectCreation(selected.id):Promise.resolve(false),
      choose:id=>{if(providers.some(p=>p.id===id))active.value=id;},
      createSupplier:()=>configure(),
      async order(ids){
        const sorted=ordered(providers,ids);
        if(sorted===providers||saving.value)return false;
        providerRows.value=sorted;saving.value=true;
        try{const receipt=await api.reorderProviders(ids);if(!receipt.ok)throw Error();return true;}
        catch(err){if(providerRows.value===sorted)providerRows.value=providers;notify(readableError(err,"未能保存顺序。"));return false;}
        finally{saving.value=false;}
      },
      rename(name){
        if(selected&&needsAccount(selected))return requireAccount();
        if(selected&&name.trim())void saveProviderField(selected.id,{name:name.trim()});
      },
      enableSupplier(is_active){
        if(selected&&needsAccount(selected))return requireAccount();
        if(selected)void saveProviderField(selected.id,{is_active});
      },
      removeSupplier(){
        const signedOut=selected&&["kiro","workbuddy","ta3","antigravity","trae"].includes(selected.api_format)&&selected.auth_status==null&&!selected.has_api_key;
        if(selected&&needsAccount(selected)&&!signedOut)return requireAccount();
        if(!selected)return;
        confirm("删除供应商","删除供应商「"+selected.name+"」及其下所有模型与凭据？此操作无法撤销。",
          ()=>removeProviderConfirmed(selected));
      },
    toggle(id,is_active){
      if(!selected||!rows.value.some(row=>row.id===id))return Promise.resolve(false);
      return writeModels(selected.id,"模型启停",()=>api.updateModel(id,{is_active}),
        (receipt,models)=>receipt.id===id&&receipt.provider_id===selected.id
          &&matchesModel(models.find(row=>row.id===id),{is_active}));
    },
    remove(ids,batch){
      if(!selected||!ids.length)return;
      const ownedIds=[...new Set(ids)];
      const record=rows.value.find(m=>m.id===ownedIds[0]);
      if(!record||ownedIds.some(id=>!rows.value.some(row=>row.id===id)))return;
      confirm(batch?"批量删除模型":"删除模型",batch?
        "确认删除选中的 "+ownedIds.length+" 个模型？删除后无法恢复。":"删除模型「"+record.name+"」？",async()=>{
        if(batch){
          await writeModels(selected.id,"批量删除模型",()=>api.batchDeleteProviderModels(selected.id,ownedIds),
            (receipt,models)=>receipt.ok===true&&receipt.deleted===ownedIds.length
              &&!models.some(row=>ownedIds.includes(row.id)),"已删除 "+ownedIds.length+" 个模型。");
        }else await writeModels(selected.id,"删除模型",()=>api.deleteModel(record.id),
          (receipt,models)=>receipt.ok===true&&!models.some(row=>row.id===record.id),"已删除模型。");
      });
    },
    async edit(id,fields){
      if(!selected||id!==null&&!rows.value.some(row=>row.id===id))return false;
      const data={
        name:fields.name,context_window:fields.context_window,is_active:fields.is_active,
        is_multimodal:fields.is_multimodal,provider_id:selected.id,
        provider:selected.api_format||"openai_compatible",api_format:selected.api_format,
        ...(id!==null||fields.reasoning_efforts.length?{reasoning_efforts:fields.reasoning_efforts}:{}),
      };
      // 挂靠模型沿用服务端目录的请求基址，不从供应商复制站点根。
      if(id===null)return addModel(selected.id,data);
      return writeModels(selected.id,"保存模型",()=>api.updateModel(id,data),
        (receipt,models)=>receipt.id===id&&receipt.provider_id===selected.id
          &&matchesModel(models.find(row=>row.id===receipt.id),data),
        "已保存模型。");
    },
    async apply(batch){
      if(!selected||!batch.model_ids.length||batch.model_ids.some(id=>!rows.value.some(row=>row.id===id)))return false;
      return writeModels(selected.id,"批量更新模型",()=>api.batchUpdateProviderModels(selected.id,batch),
        (receipt,models)=>Array.isArray(receipt)&&batch.model_ids.every(id=>
          receipt.some(row=>row.id===id&&row.provider_id===selected.id)&&matchesModel(models.find(row=>row.id===id),batch)),
        "已批量更新 "+batch.model_ids.length+" 个模型。");
    },
    async scan(){
      if(!selected||waiting||OAUTH_FORMATS.has(selected.api_format))return [];
      const [result,existing]=await Promise.all([
        api.scanProviderModels(selected.id),api.listProviderModels(selected.id),
      ]);
      const index=new Map(existing.map(m=>[m.name,m]));
      return result.models.map(row=>{
        const known=index.get(row.id);
        return {name:row.id,existing:!!known,is_active:known?.is_active??false,
          is_multimodal:known?.is_multimodal??true,context_window:known?.context_window||row.context_window||200000};
      });
    },
    async saveScan(items,invalid){
      if(!selected)return false;
      if(!items.length)return true;
      const ok=await writeModels(selected.id,"保存扫描模型",()=>api.bulkSaveProviderModels(selected.id,items),
        (receipt,models)=>Array.isArray(receipt)&&items.every(expected=>
          receipt.some(row=>row.name===expected.name&&row.provider_id===selected.id)
          &&models.some(row=>matchesModel(row,expected))));
      if(ok&&invalid)notify(invalid+" 个模型的上下文窗口不是正整数，已保留原值。");
      return ok;
    },
    };
  });
  function complete(text:string){
    if(text)notify(text);
    void refresh(true);void s.reload();
  }
  return {slot,view,actions,saving,loading,selected,needsAccount,configure,patchProvider,complete,refresh,syncStatus,proxyMode,proxyUrl,proxyOptions,confirmation,approve,
    modal,editing,name,format,url,enabled,key,message,region,ta3Base,ta3Sites,saveProvider,receipt,checkReceipt};
}
export {default as NativeModels} from "../features/settings/ModelsPage.vue";
