import {nextTick,ref,shallowRef,computed,watch,onBeforeUnmount} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {api,type DbConnectionOut,type DbPolicyOut} from "../../../client/src/api/client";
import type { NativeScope } from "../native/scope";
import {projectName} from "./projects";

export type DatabaseProps={scope:NativeScope;control:{active:boolean;busy:boolean;toggle():void}};
const engines=[
  {value:"mysql",label:"MySQL",port:3306},
  {value:"postgresql",label:"PostgreSQL",port:5432},
  {value:"sqlserver",label:"SQL Server",port:1433},
];
const features=[
  ["allow_read","读取数据和表结构"],["allow_write","写入、更新和删除数据"],
  ["allow_ddl","修改表结构（含删除数据表）"],["require_approval","逐条审批后执行"],
] as const;
type Editor={original?:DbConnectionOut;name:string;kind:string;host:string;port:string;database:string;username:string;password:string};
function validLimit(value:string){
  return /^[1-9]\d*$/.test(value)&&Number.isSafeInteger(Number(value))&&Number(value)<=2147483647;
}

export function useDatabase(p:DatabaseProps,emit:(event:"close")=>void){
  const projects=computed(()=>p.scope.projects.filter(item=>!item.archived));
  const project=ref(projects.value.find(x=>x.id===p.scope.projectId)?.id??projects.value[0]?.id);
  const rows=shallowRef<DbConnectionOut[]>([]),saved=shallowRef<DbPolicyOut>(),draft=ref<DbPolicyOut>();
  const rowLimit=ref(""),timeout=ref(""),editor=ref<Editor>();
  const pending=ref(false),loading=ref(false),error=ref(""),message=ref("");
  const busy=computed(()=>pending.value||loading.value||p.control.busy);
  const dirty=computed(()=>{
    const initial=saved.value,now=draft.value;
    return !!initial&&!!now&&(features.some(([k])=>initial[k]!==now[k])
      ||String(initial.row_limit)!==rowLimit.value||String(initial.timeout_s)!==timeout.value);
  });
  const exists=(id:number)=>projects.value.some(item=>item.id===id);
  function apply(data:DbPolicyOut){
    saved.value=data;draft.value={...data};rowLimit.value=String(data.row_limit);timeout.value=String(data.timeout_s);
  }
  async function discard(){
    return !editor.value&&!dirty.value||(await confirmDialog({message:"放弃未保存的连接或权限更改？"}));
  }
  async function close(){
    if(pending.value||p.control.busy||!(await discard()))return;
    editor.value=undefined;emit("close");
  }
  let generation=0,disposed=false;
  onBeforeUnmount(()=>{generation++;disposed=true;editor.value=undefined;});
  async function load(){
    const id=project.value,seq=++generation;
    rows.value=[];editor.value=undefined;draft.value=saved.value=undefined;
    error.value=message.value="";loading.value=false;
    if(!id||!exists(id))return;
    loading.value=true;
    try{
      const [list,policy]=await Promise.all([api.listDbConnections(id),api.getDbPolicy(id)]);
      if(seq!==generation)return;
      if(!exists(id)||policy.project_id!==id||!Array.isArray(list)||list.some(row=>row.project_id!==id))throw Error();
      rows.value=list;apply(policy);
    }catch{if(seq===generation)error.value="无法读取此项目的连接和权限。";}
    finally{if(seq===generation)loading.value=false;}
  }
  watch(project,load,{immediate:true});
  function edit(row?:DbConnectionOut){
    message.value=error.value="";
    editor.value={original:row,name:row?.name||"",kind:row?.kind||"mysql",host:row?.host||"127.0.0.1",
      port:String(row?.port||3306),database:row?.database||"",username:row?.username||"",password:""};
  }
  async function change(action:()=>Promise<boolean>,success:string,refresh=true){
    const id=project.value;
    if(!id||!exists(id)||busy.value||disposed)return;
    const focused=document.activeElement;
    pending.value=true;error.value=message.value="";
    try{
      if(!await action())throw Error();
      if(disposed||id!==project.value)return;
      if(refresh){
        editor.value=undefined;
        const list=await api.listDbConnections(id);
        if(disposed||id!==project.value)return;
        if(!exists(id)||!Array.isArray(list)||list.some(item=>item.project_id!==id))throw Error();
        rows.value=list;
      }
      message.value=success;
    }catch{
      if(!disposed)error.value="操作未确认。请核对配置和连接状态后重试。";
    }finally{
      pending.value=false;
      void nextTick(()=>{
        if(!disposed&&focused instanceof HTMLElement&&focused.isConnected&&focused.closest(".desk-db-modal")
          &&document.activeElement===document.body)focused.focus({preventScroll:true});
      });
    }
  }
  function saveConnection(){
    const form=editor.value,id=project.value;
    if(!form||!id||form.original&&form.original.project_id!==id)return;
    const {kind,host,name,database,username,password,port}=form;
    if(!host.trim()||!name.trim()||!validLimit(port)||Number(port)>65535){error.value="请填写名称、主机和 1 至 65535 之间的端口。";return;}
    const payload={kind,host:host.trim(),name:name.trim(),database,username,port:Number(port),...(password?{password}:{})};
    const row=form.original;
    void change(async()=>row?(await api.updateDbConnection(row.id,payload)).ok:
      (await api.createDbConnection({...payload,project_id:id,is_active:false})).ok,row?"连接已保存。":"已添加连接，尚未启用。");
  }
  async function savePolicy(){
    const d=draft.value,id=project.value,initial=saved.value;
    if(!id||!d||d.project_id!==id||!initial||!dirty.value)return;
    if(!validLimit(rowLimit.value)||!validLimit(timeout.value)){error.value="行数和超时须为正整数。";return;}
    if((d.allow_ddl&&!initial.allow_ddl||d.allow_write&&!initial.allow_write||!d.require_approval&&initial.require_approval)
      &&!(await confirmDialog({message:"此更改将扩大数据库操作权限。确认应用到当前项目？",danger:true})))return;
    const payload={allow_read:d.allow_read,allow_write:d.allow_write,allow_ddl:d.allow_ddl,require_approval:d.require_approval,
      row_limit:Number(rowLimit.value),timeout_s:Number(timeout.value)};
    void change(async()=>{
      const next=await api.setDbPolicy(id,payload);
      if(next.project_id!==id||Object.entries(payload).some(([k,v])=>next[k as keyof DbPolicyOut]!==v))return false;
      if(!disposed)apply(next);return true;
    },"项目权限已保存。",false);
  }
  const choices=computed(()=>projects.value.map(row=>({value:row.id,label:projectName(row)})));
  async function choose(value:unknown){
    if(typeof value==="number"&&project.value!==value&&(await discard()))project.value=value;
  }
  function engine(value:unknown){
    const next=engines.find(e=>e.value===value);
    if(editor.value&&next){editor.value.kind=next.value;editor.value.port=String(next.port);}
  }
  function toggle(item:DbConnectionOut,enabled:boolean){
    void change(async()=>(await api.updateDbConnection(item.id,{is_active:enabled})).ok,enabled?"已启用连接。":"已停用连接。");
  }
  async function remove(item:DbConnectionOut){
    if(await confirmDialog({message:"确认删除「"+item.name+"」的本地连接配置？",danger:true}))void change(async()=>(await api.deleteDbConnection(item.id)).ok,"连接已移除。");
  }
  async function probe(item:DbConnectionOut){
    const id=project.value,seq=generation;
    if(disposed||busy.value||!id||id!==item.project_id||!exists(id))return;
    pending.value=true;error.value=message.value="";
    try{
      const result=await api.testDbConnection(item.id);
      if(seq!==generation||id!==project.value||!exists(id))return;
      if(result.ok&&result.server?.trim())message.value="连接成功 · "+result.server;
      else error.value=result.error||"没有收到数据库版本信息。";
    }catch{if(seq===generation)error.value="未能核对连接，请检查配置。";}
    finally{pending.value=false;}
  }
  function revert(){if(saved.value)apply(saved.value);}
  return {engines,features,choices,choose,project,engine,rows,draft,rowLimit,timeout,editor,pending,
    loading,error,message,busy,dirty,close,load,edit,saveConnection,savePolicy,toggle,remove,probe,revert};
}
