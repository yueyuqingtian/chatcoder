import { computed,ref,onMounted,onBeforeUnmount,shallowRef } from "vue";
import { MemberBook,limitCount,sortedMembers,type TeamHost,type TeamPreferences,type Row,type Detail } from "../core/team";

type DialogKind="reset"|"resetPrompt"|"delete"|"create";
type Tab="edit"|"default"|"preview";
export function useTeam(host:TeamHost){
  const members=shallowRef<Row[]>([]);
  const settings=ref<TeamPreferences>();
  const models=shallowRef<Awaited<ReturnType<TeamHost["models"]>>>([]);
  const modelById=computed(()=>{
    const index=new Map<number,(typeof models.value)[number]|undefined>();
    for(const m of models.value)index.set(m.id,index.has(m.id)||!m.available?undefined:m);
    return index;
  });
  const active=ref<number>(),detail=ref(false),filter=ref("");
  const tab=ref<Tab>("edit"),format=ref<"ta3"|"standard">("standard");
  const preview=shallowRef<Detail["preview"]>();
  const loadIssue=ref(""),settingsIssue=ref(""),detailIssue=ref(""),rules=ref(false);
  const pending=ref(false),stamp=ref(0),limitDraft=ref("");
  const dialog=ref<DialogKind>(),dialogIssue=ref(""),busy=ref(false);
  const create=ref<{name:string;description:string;execution_mode:"readonly"|"agent"}>(
    {name:"",description:"",execution_mode:"readonly"});
  const lifetime=new AbortController();
  const {signal}=lifetime;
  let detailController:AbortController|undefined;
  let previewRequest=0,configGeneration=0;
  let chain=Promise.resolve();
  let pendingLimit:number|undefined,timer:number|undefined;
  const book=new MemberBook(host,row=>{
    if(signal.aborted)return;
    stamp.value++;
    if(row)members.value=members.value.map(old=>old.id===row.id?row:old);
  });
  const current=computed(()=>{
    void stamp.value;
    return active.value===undefined?undefined:book.get(active.value);
  });
  const shown=computed(()=>{
    const q=filter.value.trim().toLowerCase();
    return !q?members.value:members.value.filter(m=>(m.display_name+" "+(m.description??"")).toLowerCase().includes(q));
  });
  async function select(id?:number,show=true){
    const before=active.value;
    if(before!==undefined&&before!==id)void book.flush(before);
    active.value=id;detail.value=show;
    detailIssue.value="";preview.value=undefined;tab.value="edit";rules.value=false;
    detailController?.abort();
    previewRequest++;
    if(id===undefined||book.seen(id)||signal.aborted)return;
    const ctrl=detailController=new AbortController();
    try{
      const row=await host.detail(id,ctrl.signal);
      if(!ctrl.signal.aborted&&!signal.aborted&&row.id===id)book.record(row);
    }catch{
      if(!ctrl.signal.aborted&&!signal.aborted)detailIssue.value="成员详情读取失败。";
    }
  }
  async function load(){
    if(signal.aborted||pending.value)return;
    pending.value=true;loadIssue.value="";
    const revision=configGeneration;
    try{
      const result=await Promise.allSettled([host.list(signal),host.config(signal),host.models(signal)]);
      if(signal.aborted)return;
      const [a,b,c]=result;
      if(a.status==="fulfilled"){
        members.value=sortedMembers(a.value);
        if(active.value===undefined)void select(members.value[0]?.id,false);
      }
      if(b.status==="fulfilled"&&revision===configGeneration){
        settings.value=b.value;
        limitDraft.value=String(b.value.max_concurrent_subagents??4);
      }
      if(c.status==="fulfilled")models.value=c.value;
      if(result.some(s=>s.status==="rejected"))loadIssue.value="部分团队设置读取失败。";
    }finally{pending.value=false;}
  }
  function configure(fields:TeamPreferences){
    const generation=++configGeneration;
    settings.value={...settings.value,...fields};
    settingsIssue.value="";
    chain=chain.then(async()=>{
      try{await host.save(fields);}
      catch{
        if(signal.aborted)return;
        settingsIssue.value="偏好保存未确认。请核对最新设置。";
        try{
          const live=await host.config(signal);
          if(signal.aborted||generation!==configGeneration)return;
          settings.value=live;
          if(pendingLimit===undefined)limitDraft.value=String(live.max_concurrent_subagents??4);
        }catch{/* 保留读取失败提示 */}
      }
    });
  }
  function flushLimit(){
    clearTimeout(timer);
    if(pendingLimit===undefined){
      limitDraft.value=String(settings.value?.max_concurrent_subagents??4);return;
    }
    const value=pendingLimit;
    pendingLimit=undefined;
    limitDraft.value=String(value);
    configure({max_concurrent_subagents:value});
  }
  function limit(value:string,now=false){
    clearTimeout(timer);
    limitDraft.value=value;
    pendingLimit=value.trim()&&Number.isFinite(Number(value))?limitCount(Number(value)):undefined;
    if(now)flushLimit();else timer=window.setTimeout(flushLimit,300);
  }
  async function view(next:Tab,kind=format.value){
    tab.value=next;format.value=kind;preview.value=undefined;
    const request=++previewRequest;
    const id=active.value;
    const valid=()=>request===previewRequest&&!signal.aborted&&active.value===id;
    if(id===undefined||next!=="preview")return;
    detailIssue.value="";
    if(!await book.flush(id)){if(valid())tab.value="edit";return;}
    if(!valid())return;
    try{
      const result=await host.detail(id,signal);
      if(valid())preview.value=result.preview;
    }catch{if(valid())detailIssue.value="预览读取失败，请重新加载。";}
  }
  async function merge(id:number){
    try{
      await book.merge(id,signal);
      if(active.value===id)detailIssue.value="";
    }catch{if(active.value===id)detailIssue.value="最新版本读取失败。";}
  }
  function open(kind:DialogKind){
    dialog.value=kind;dialogIssue.value="";
    if(kind==="create")create.value={name:"",description:"",execution_mode:"readonly"};
  }
  async function confirm(){
    const action=dialog.value,id=active.value;
    if(!action||busy.value||signal.aborted)return;
    busy.value=true;dialogIssue.value="";
    try{
      if(action==="create"){
        const {name,description,execution_mode}=create.value;
        if(!name.trim())return;
        const row=await host.create({name:name.trim(),execution_mode,...(description.trim()?{description:description.trim()}:{})});
        if(signal.aborted)return;
        book.record(row);
        members.value=sortedMembers([...members.value.filter(item=>item.id!==row.id),row]);
        filter.value="";
        void select(row.id);
      }else if(id!==undefined){
        if(action==="delete"){
          if(!await book.flush(id)||signal.aborted)throw Error();
          if(!(await host.remove(id)).ok)throw Error();
          book.forget(id);
          members.value=members.value.filter(m=>m.id!==id);
          void select(members.value[0]?.id,false);
        }else{
          await book.reset(id,action==="reset"?"all":"prompt");
          void view("edit");
        }
      }
      dialog.value=undefined;
    }catch{dialogIssue.value="操作未确认，请核对成员与版本后再提交。";}
    finally{busy.value=false;}
  }
  onMounted(()=>void load());
  onBeforeUnmount(()=>{
    lifetime.abort();detailController?.abort();book.close();
    flushLimit();
  });
  return {host,settings,members,models,modelById,book,pending,active,detail,filter,tab,format,preview,
    loadIssue,settingsIssue,detailIssue,rules,limitDraft,dialog,dialogIssue,busy,create,
    current,shown,load,select,configure,flushLimit,limit,view,merge,open,confirm};
}
export type Team=ReturnType<typeof useTeam>;
