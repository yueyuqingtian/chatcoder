import { Slots } from "../../core/slots";

const actionSlot="settings.action";
const controls=Object.freeze({
  pick:Object.freeze({label:"选择清单",primary:true}),
  clear:Object.freeze({label:"清除结果",primary:false}),
});
type Id=keyof typeof controls;
type Descriptor={name:typeof actionSlot;id:Id;order:number;priority?:number};

// plan-20261217-kernel：仅这个检查窗是设置动作的根宿主。列表按契约排序，内容映射固定的 Naive 按钮，
// 不把外部组件、HTML、事件名或函数传入模板；旧插件回收时，保留的入口引用也立即失效。
export function manifestToolbar(signal:AbortSignal){
  const slots=new Slots();
  if(signal.aborted)throw Error("清单检查已关闭");
  const dispose=slots.declare(actionSlot,"list");
  signal.addEventListener("abort",dispose,{once:true});
  function register(spec:Descriptor,control:(typeof controls)[Id]){
    const {name,id,order,priority}=spec;
    if(signal.aborted||name!==actionSlot||!Object.hasOwn(controls,id)||controls[id]!==control)
      throw Error("未授权的检查动作");
    return slots.register({slot:name,id,order,priority,component:control},"chatcoder.manifest");
  }
  register({name:actionSlot,id:"clear",order:20},controls.clear);
  register({name:actionSlot,id:"pick",order:10},controls.pick);
  const rows=slots.resolve(actionSlot).map(row=>{
    const id=row.id as Id;
    return Object.freeze({...controls[id],id});
  });
  return Object.freeze({
    get rows(){return signal.aborted?[]:rows;},
    run(id:Id,perform:Record<Id,()=>void>){
      if(signal.aborted||!rows.some(row=>row.id===id))return false;
      try{perform[id]();return true;}catch{return false;}
    },
  });
}
