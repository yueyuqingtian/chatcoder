import {computed,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import type {InstalledPet,PetPref} from "../../../../client/src/pet/petApi";
import type {PetHost} from "../../plugins/pets";

type Approval={title:string;message:string;label:string;danger?:boolean;run:()=>Promise<unknown>};
export function usePets(host:PetHost){
  const state=shallowRef(host.read());
  const busy=ref(false),loading=ref(true),warning=ref(""),notice=ref(""),approval=shallowRef<Approval>();
  const blocked=computed(()=>busy.value||!!state.value.busySlug);
  const current=computed(()=>state.value.installed.find(item=>item.slug===state.value.pref?.slug));
  const directoryLabel=computed(()=>{
    const d=state.value.petsDir;
    return d?d.dir+(d.custom?"":"（默认）")+(d.fallback?" · 默认位置不可写，改用用户数据目录。":""):
      "更改目录时会尝试迁移已安装的宠物。";
  });
  let alive=true,offStore:(()=>void)|undefined,offMain:(()=>void)|undefined;
  async function init(){
    loading.value=true;
    try{await state.value.init();}
    catch{if(alive)warning.value="桌宠偏好未能读取。";}
    finally{if(alive)loading.value=false;}
  }
  onMounted(()=>{
    if(!host.desktop)return;
    offStore=host.subscribe(next=>{if(alive)state.value=next;});
    offMain=host.listen(state.value.syncPref);
    void init();
  });
  onBeforeUnmount(()=>{
    alive=false;offMain?.();offStore?.();approval.value=undefined;
  });
  async function call(action:()=>Promise<unknown>){
    if(blocked.value||!alive)return;
    busy.value=true;warning.value="";
    try{await action();}
    catch{if(alive)warning.value="操作未成功，请确认桌面客户端可用后重试。";}
    finally{if(alive)busy.value=false;}
  }
  function edit(patch:Partial<PetPref>){
    if(!blocked.value&&alive&&state.value.pref)void state.value.setPref(patch);
  }
  function choose(record:InstalledPet){
    if(!record.broken&&state.value.installed.includes(record))edit({slug:record.slug,enabled:true,visible:true});
  }
  function remove(record:InstalledPet){
    if(blocked.value||!alive)return;
    const dir=state.value.petsDir?.dir;
    approval.value={title:"移除桌宠？",message:"将移除本机安装的「"+(record.displayName||record.slug)+"」。",
      label:"移除",danger:true,run:async()=>{
        if(dir!==state.value.petsDir?.dir||!state.value.installed.includes(record))throw Error();
        return state.value.remove(record.slug);
      }};
  }
  async function directory(target?:string){
    const dir=target??await host.browse();
    if(!alive||dir==null||(target===undefined&&!dir.trim()))return;
    const origin=state.value.petsDir?.dir;
    approval.value={title:"更改安装目录？",message:"已安装的桌宠将尝试迁移至"+(dir||"默认位置")+"。",
      label:"迁移",run:async()=>{
        if(origin!==state.value.petsDir?.dir)throw Error();
        notice.value="";
        const result=await state.value.setPetsDir(dir);
        if(!alive||!result)return;
        notice.value="已迁移 "+result.moved+" 只。"+(result.skipped?"保留在原位置 "+result.skipped+" 只。":"");
      }};
  }
  function confirm(){
    const target=approval.value;approval.value=undefined;
    if(target)void call(target.run);
  }
  function reveal(action:(slug:string)=>Promise<boolean>){
    const item=current.value;
    if(item)void call(async()=>{if(!await action(item.slug))throw Error();});
  }
  return {state,loading,warning,notice,approval,blocked,current,directoryLabel,init,call,edit,choose,remove,directory,confirm,reveal};
}
