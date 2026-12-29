/** plan-20261216-models：只将展示投影与语义动作交给 Vue。原有连接/账号通道不经插件。 */
import { useCallback, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { h, type VNode } from "vue";
import { api, ApiError, type ModelOut, type ProviderOut } from "../../api/client";
import { PageActions } from "../../components/ui";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { OAUTH_FORMATS } from "../../components/chat/modelGroups";
import { useModelsPanelOperations } from "../../components/settings/ModelsPanel.Operations";
import { ProviderFormModal } from "../../components/settings/ModelsPanel.forms";
import { ProviderConnection } from "../../components/settings/ModelsPanel.Connection";
import { API_FORMAT_LABEL, CONTEXT_PRESETS, CredentialFormModal, REASONING_OPTS, notify } from "../../components/settings/ModelsPanel.shared";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { action } from "../../../../frontend/src/plugins/settingRows";
import { Models, providerFields } from "../../../../frontend/src/models/Models";
import type { Actions, Catalog, Item, Supplier } from "../../../../frontend/src/models/contract";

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
function ordered(list:ProviderOut[],ids:number[]){
  const map=new Map(list.map(row=>[row.id,row]));
  if(list.length!==ids.length||new Set(ids).size!==list.length||ids.some(id=>!map.has(id)))return list;
  return ids.map(id=>map.get(id)!);
}
type Creation={before:Set<number>;expected:Parameters<typeof api.createModel>[0];id?:number};
// plan-align23-1 目录核对可能跨设置页卸载，未确认的写请求不得在下一次提交中重复发送。
const pending=new Map<number,Creation>();
const creating=new Set<number>();
function themed(render:()=>VNode){
  return h(WorkbenchTheme,null,{default:render});
}

export default function ModelSettings(){
  const operations=useModelsPanelOperations();
  const state=operations.fromProvider;
  const {providers,setProviders,independentModels,selected,setSelectedId,providerModels,
    detailProviderId,detailLoading,modelsError,listState,load,loadDetail,setConfirmDialog,confirmDialog,closeConfirm}=state;
  const [slot,setSlot]=useState<HTMLElement|null>(null);
  const connection=useCallback((el:HTMLElement|null)=>setSlot(el),[]);
  const suppliers=useMemo(()=>providers.map(supplier),[providers]);
  const rows=useMemo(()=>providerModels.map(item),[providerModels]);
  const independent=useMemo(()=>independentModels.map(m=>({id:m.id,name:m.name,active:m.is_active})),[independentModels]);
  const waiting=!!selected&&(detailProviderId!==selected.id||detailLoading);
  const active=useRef(selected?.id);
  active.current=selected?.id;
  const [,refreshReceipt]=useState(0);
  async function verifyCreation(){
    const owner=selected?.id;
    if(owner===undefined||creating.has(owner))return false;
    const ticket=pending.get(owner);
    if(!ticket)return false;
    try{
      const list=await api.listProviderModels(owner);
      if(active.current!==owner||pending.get(owner)!==ticket)return false;
      const d=ticket.expected;
      const matches=list.filter(m=>m.provider_id===owner&&!ticket.before.has(m.id)
        &&(ticket.id===undefined||ticket.id===m.id)&&m.name===d.name
        &&m.context_window===d.context_window&&m.is_active===d.is_active&&m.is_multimodal===d.is_multimodal
        &&(!d.reasoning_efforts||JSON.stringify(m.reasoning_efforts)===JSON.stringify(d.reasoning_efforts)));
      if(matches.length!==1){notify("未能唯一核对新增模型，请检查目录，不会重复提交。");return false;}
      pending.delete(owner);
      refreshReceipt(v=>v+1);
      state.detailCache.current.delete(owner);
      void refresh().catch(()=>notify("新增模型已核对，目录刷新失败，请重试刷新。"));
      return true;
    }catch{notify("暂时无法核对模型目录，请稍后重试。");return false;}
  }
  const view:Catalog={
    suppliers,selected:suppliers.find(p=>p.id===selected?.id)||null,independent,
    items:waiting?[]:rows,list:listState,loading:waiting,failed:!waiting&&modelsError,
  };

  async function refresh(){
    await load();
    if(selected)await loadDetail(selected,true,true);
  }
  async function mutate(run:()=>Promise<unknown>,options:{reloadList?:boolean;inline?:boolean}={}){
    if(!selected||waiting)return false;
    try{
      await run();
      state.detailCache.current.delete(selected.id);
      await Promise.all([loadDetail(selected,true,true),options.reloadList?load():undefined]);
      return true;
    }catch{
      // 有编辑窗口时由窗口内的提示负责；避免重试成功后全局旧错误仍盖在首页。
      if(!options.inline)notify("未能保存模型变更，请稍后重试。");
      return false;
    }
  }
  function confirm(title:string,message:string,run:()=>Promise<void>){
    setConfirmDialog({open:true,title,message,danger:true,onConfirm:async()=>{
      closeConfirm();
      await run();
    }});
  }
  const actions:Actions={
    pendingCreation:!!selected&&pending.has(selected.id),verifyCreation,
    connection,refresh,efforts:REASONING_OPTS,presets:CONTEXT_PRESETS,
    choose:id=>{if(providers.some(p=>p.id===id))setSelectedId(id);},
    createSupplier:()=>{state.setEditingProvider(null);state.setShowProviderForm(true);},
    async order(ids){
      const original=providers.map(p=>p.id);
      if(ordered(providers,ids)===providers)return false;
      setProviders(prev=>ordered(prev,ids));
      try{
        await api.reorderProviders(ids);
        return true;
      }catch{
        setProviders(prev=>ordered(prev,original));
        notify("未能保存供应商顺序，已还原。");
        return false;
      }
    },
    rename(name){if(selected&&name.trim())void operations.patchProvider(selected.id,{name:name.trim()});},
    enableSupplier(is_active){if(selected)void operations.patchProvider(selected.id,{is_active});},
    removeSupplier(){
      if(!selected)return;
      confirm("删除供应商","删除供应商「"+selected.name+"」及其下所有模型与凭据？",async()=>{
        try{
          await api.deleteProvider(selected.id);
          state.detailCache.current.delete(selected.id);
          await load();
        }catch{notify("删除供应商失败，请刷新后重试。");}
      });
    },
    toggle:(id,is_active)=>mutate(()=>api.updateModel(id,{is_active})),
    remove(ids,batch){
      if(!selected||!ids.length)return;
      const record=rows.find(m=>m.id===ids[0]);
      if(!record)return;
      confirm(batch?"批量删除模型":"删除模型",batch?
        "确认删除选中的 "+ids.length+" 个模型？删除后无法恢复。":"删除模型「"+record.name+"」？",async()=>{
        if(batch){
          await mutate(async()=>{
            const result=await api.batchDeleteProviderModels(selected.id,ids);
            notify("已删除 "+result.deleted+" 个模型");
          },{reloadList:true});
        }else await mutate(()=>api.deleteModel(record.id),{reloadList:true});
      });
    },
    async edit(id,fields){
      if(!selected)return false;
      const data={
        name:fields.name,context_window:fields.context_window,is_active:fields.is_active,
        is_multimodal:fields.is_multimodal,provider_id:selected.id,
        provider:selected.api_format||"openai_compatible",api_format:selected.api_format,
        ...(id!==null||fields.reasoning_efforts.length?{reasoning_efforts:fields.reasoning_efforts}:{}),
      };
      // 挂靠模型沿用服务端目录的请求基址，不从供应商复制站点根。
      if(id!==null)return mutate(()=>api.updateModel(id,data),{reloadList:true,inline:true});
      const owner=selected.id;
      if(waiting||creating.has(owner))return false;
      if(pending.has(owner))return verifyCreation();
      creating.add(owner);
      try{
        const list=await api.listProviderModels(owner);
        if(active.current!==owner||list.some(m=>m.provider_id!==owner))return false;
        const ticket:Creation={before:new Set(list.map(m=>m.id)),expected:data};
        pending.set(owner,ticket);
        refreshReceipt(v=>v+1);
        const result=await api.createModel(data);
        if(result.provider_id===owner&&Number.isSafeInteger(result.id))ticket.id=result.id;
      }catch(e){
        if(e instanceof ApiError&&e.status>=400&&e.status<500&&e.status!==408)pending.delete(owner);
        refreshReceipt(v=>v+1);
        notify(pending.has(owner)?"新增结果未确认，请核对目录，不要重复提交。":"模型未创建，请检查配置和连接。");
        return false;
      }finally{creating.delete(owner);}
      return verifyCreation();
    },
    async apply(batch){
      if(!selected)return false;
      const ok=await mutate(()=>api.batchUpdateProviderModels(selected.id,batch),{inline:true});
      if(ok)notify("已批量更新 "+batch.model_ids.length+" 个模型");
      return ok;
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
      const ok=await mutate(()=>api.bulkSaveProviderModels(selected.id,items),{reloadList:true,inline:true});
      if(ok&&invalid)notify(invalid+" 个模型的上下文窗口不是正整数，已保留原值。");
      return ok;
    },
  };

  return <>
    <PageActions>
      <NaiveHost className="wb-model-actions" node={themed(()=>h("div",{class:"wb-setting-actions"},[
        action("刷新",()=>void refresh()),action("添加供应商",actions.createSupplier,false,true),
      ]))}/>
    </PageActions>
    <NaiveHost className="wb-model-host" node={themed(()=>h(Models,{view,actions}))}/>
    {slot&&selected&&!waiting&&createPortal(<ProviderConnection key={selected.id} operations={operations}/>,slot)}
    <ProviderFormModal open={state.showProviderForm} editing={state.editingProvider}
      renderFields={(...args)=><NaiveHost node={themed(()=>providerFields(...args))}/>}
      onClose={()=>state.setShowProviderForm(false)} onSaved={load}/>
    <CredentialFormModal open={state.showCredForm} providerId={selected?.id??null} editing={state.editingCred}
      onClose={()=>{state.setShowCredForm(false);state.setEditingCred(null);}}
      onSaved={async()=>{await loadDetail(selected,true,true);await load();}}/>
    <ConfirmDialog open={confirmDialog.open} title={confirmDialog.title} message={confirmDialog.message}
      danger={confirmDialog.danger} onCancel={closeConfirm} onConfirm={confirmDialog.onConfirm}/>
  </>;
}
