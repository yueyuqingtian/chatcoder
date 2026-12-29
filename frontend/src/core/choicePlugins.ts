/** plan-20261216：12 个兼容界面与新 Vue 插件使用同一 WebKernel。
 * 这里只保留已链接模块的清理把手；候选目录、当前呈现和回退均从真实槽位读取。
 */
import { type WebKernel, type ClientPlugin } from "./slots";

type Off = () => void;
type Choice = {id:string;slot:string;builtin:boolean;replaceable:boolean;component:unknown};
type Group = {root:Off;entries:Map<string,Off>;selection?:Off;stop:Off};
const owner=(slot:string)=>"workbench.surface."+slot;
const list=(slot:string)=>owner(slot)+".choices";
const active=(slot:string)=>owner(slot)+".current";
const item=(slot:string,id:string)=>owner(slot)+".entry."+id;
function local(name:string,inject:string[],activate:ClientPlugin["activate"]):ClientPlugin{
  return {manifest:{name,exports:{"./client":"./client.js"},
    dsh:{client:{platform:"web",inject:["slots",...inject]}}},activate};
}

export function createChoices<T extends Choice>(kernel:WebKernel) {
  type Name=T["slot"];
  const {slots}=kernel;
  const groups=new Map<Name,Group>();
  const listeners=new Set<Off>();
  let version=0;
  function updated(){
    version++;
    for(const fn of [...listeners])fn();
  }
  const read=(slot:Name)=>slots.component<T>(active(slot))??null;
  const choices=(slot:Name)=>slots.resolve(list(slot)).map(row=>row.component as T);
  function root(slot:Name):Group{
    const dispose=kernel.boot([local(owner(slot),[],({slots:api})=>{
      api.declare(list(slot),"keyed");
      api.declare(active(slot),"single");
    })]);
    const catalog=slots.subscribeTo(list(slot),updated);
    const chosen=slots.subscribeTo(active(slot),updated);
    return {root:dispose,entries:new Map(),stop:()=>{catalog();chosen();}};
  }
  function register(entry:T){
    const {slot,id}=entry;
    if(!id||!slot||!entry.component)return;
    const base=choices(slot).find(row=>row.builtin);
    if(entry.builtin?Boolean(base):!base?.replaceable||id.startsWith("builtin."))return;
    if(slots.component(list(slot),id))return;
    slots.batch(()=>{
      let group=groups.get(slot);
      if(!group){
        group=root(slot);
        groups.set(slot,group);
      }
      const snapshot=Object.freeze({...entry});
      try{
        group.entries.set(id,kernel.boot([local(item(slot,id),[owner(slot)],({slots:api})=>{
          api.register({slot:list(slot),key:id,id,component:snapshot});
          if(snapshot.builtin)api.register({slot:active(slot),id,component:snapshot,priority:100});
        })]));
      }catch(error){
        if(!group.entries.size){group.stop();group.root();groups.delete(slot);}
        throw error;
      }
    });
  }
  function select(slot:Name,id:string){
    const group=groups.get(slot);
    const target=slots.component<T>(list(slot),id);
    if(!group||!target||!choices(slot).some(value=>value.builtin&&value.replaceable))return false;
    if(read(slot)===target)return true;
    slots.batch(()=>{
      group.selection?.();
      group.selection=target.builtin?undefined:kernel.boot([
        local(owner(slot)+".override",[item(slot,id)],({slots:api})=>{
          api.register({slot:active(slot),id,component:target,priority:0});
        }),
      ]);
    });
    return true;
  }
  function remove(id:string){
    slots.batch(()=>{
      for(const [slot,group] of groups){
        const target=slots.component<T>(list(slot),id);
        if(!target||target.builtin)continue;
        if(read(slot)===target){group.selection?.();group.selection=undefined;}
        group.entries.get(id)?.();
        group.entries.delete(id);
      }
    });
  }
  function dispose(){
    slots.batch(()=>{
      for(const group of groups.values()){
        group.stop();
        group.root();
      }
      groups.clear();
    });
    updated();
    listeners.clear();
  }
  return {
    register,select,remove,dispose,read,choices,
    all:()=>[...groups.keys()].flatMap(choices),
    subscribe(fn:Off){listeners.add(fn);return ()=>{listeners.delete(fn);};},
    version:()=>version,
    observe(slot:Name,fn:Off){return slots.subscribeTo(active(slot),fn);},
  };
}
