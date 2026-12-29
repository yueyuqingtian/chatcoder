import {computed,ref,shallowRef,onBeforeUnmount} from "vue";
import {api} from "../../../client/src/api/client";
import type {RepositoryList} from "../installed/contract";
function origin(source:string){
  try{
    const url=new URL(source);
    if(["https:","http:","ssh:"].includes(url.protocol))return url.host;
  }catch{/* 不展示未经处理的地址 */}return "Git";
}
export function repositories(refresh:()=>Promise<void>,notify:(msg:string)=>void){
  const url=ref(""),visible=ref(false),busy=ref(false),loading=ref(false),error=ref(false);
  const records=shallowRef<Awaited<ReturnType<typeof api.listSkillRepos>>>([]);
  const selected=shallowRef<RepositoryList["selected"]>();
  let revision=0,disposed=false;
  function close(){
    revision++;visible.value=false;url.value="";selected.value=undefined;records.value=[];
  }
  onBeforeUnmount(()=>{disposed=true;close();});
  async function list(){
    if(disposed||!visible.value)return;
    const seq=++revision;
    loading.value=true;error.value=false;
    try{
      const items=await api.listSkillRepos();
      if(seq===revision)records.value=items;
    }catch{if(seq===revision)error.value=true;}
    finally{if(seq===revision)loading.value=false;}
  }
  function open(){visible.value=true;void list();}
  async function run(action:()=>Promise<void>){
    if(disposed||busy.value||loading.value||!visible.value)return;
    busy.value=true;
    try{await action();}
    catch{if(!disposed)notify("仓库操作未确认，请核对来源和列表。");}
    finally{busy.value=false;}
  }
  const view=computed<RepositoryList|undefined>(()=>{
    if(!visible.value)return;
    return {
      busy:busy.value,loading:loading.value,error:error.value,url:url.value,edit:v=>url.value=v,
      close,retry:list,create:()=>void run(async()=>{
        const result=await api.createSkillRepo({url:url.value.trim()});
        if(!result?.id)throw Error();
        url.value="";await list();
      }),selected:selected.value,
      repos:records.value.map(r=>({
        id:r.id,name:r.name,count:r.skill_count,origin:origin(r.url),
        forget:()=>void run(async()=>{
          if(!(await api.deleteSkillRepo(r.id)).ok)throw Error();
          selected.value=undefined;await list();
        }),
        sync:()=>void run(async()=>{
          const result=await api.syncSkillRepo(r.id);
          selected.value={title:r.name,items:result.skills.map(v=>({
            name:v.name,label:v.display_name||v.name,description:v.description||"",
            add:()=>void run(async()=>{
              const saved=await api.importRepoSkill(r.id,v.name);
              if(!saved.ok||!saved.id)throw Error();
              if(!disposed){await refresh();notify("已导入「"+(v.display_name||v.name)+"」。");}
            }),
          }))};
          await list();
        }),
      })),
    };
  });
  return {open,view};
}
