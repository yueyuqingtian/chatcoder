import { createViews } from "./viewSlots";
import { h } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { providers,Models,effort,type ModelsView } from "../../../frontend/src/composer-menus/Models";
import { providerKindLabel,type ModelGroup } from "../components/chat/modelGroups";
import "../../../frontend/src/composer-menus/floats.css";

const views = createViews("workbench.composer-model-options", { providers, Models, effort });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

type Groups={
  groups:ModelGroup[];shown:ModelGroup;en:boolean;
  credits:Record<number,number|null>;busy:Record<number,boolean>;refresh(id:number):void;pick(name:string):void;
};
export function ProviderOptions(s:Groups){
  const Draw = views.useView("providers");
  return <NaiveHost className="wb-menu-slot" node={h(WorkbenchTheme,null,{default:()=>Draw(s.groups.map(g=>{
    const pid=g.providerId;
    const credit=pid!=null?s.credits[pid]:null;
    const busy=pid!=null&&!!s.busy[pid];
    const amount=credit==null?busy?(s.en?"Refreshing…":"刷新中…"):"--":
      credit.toLocaleString(s.en?"en":"zh-CN",{maximumFractionDigits:2});
    const kind=providerKindLabel(g);
    return {name:g.name,current:g.name===s.shown.name,kind:s.en&&kind==="账号"?"Account":kind,
      credits:g.workbuddy&&pid!=null?{busy,label:(s.en?"Credits ":"积分 ")+amount,refresh:()=>s.refresh(pid)}:undefined,
      pick:()=>s.pick(g.name)};
  }),s.en)})}/>;
}

export function ModelOptions(s:{group:ModelGroup;selected:number|null;en:boolean;pick(id:number):void}){
  const rows=s.group.models;
  const view:ModelsView={
    title:s.en?"Model":"模型",count:rows.length,selected:rows.findIndex(m=>m.id===s.selected),
    get(i){
      const model=rows[i],labels:string[]=[];
      if(model.is_multimodal)labels.push(s.en?"Vision":"视觉");
      if(model.trae_max_context)labels.push(s.en?"Long context":"长上下文");
      if(model.trae_consumption_rate)labels.push((s.en?"Usage ×":"消耗×")+model.trae_consumption_rate);
      return {id:model.id,name:model.name,labels,pick:()=>s.pick(model.id)};
    },
  };
  const Draw = views.useView("Models");
  return <NaiveHost className="wb-menu-slot" node={h(WorkbenchTheme,null,{default:()=>h(Draw,{key:s.group.name,view})})}/>;
}
export function EffortCaption(s:{label:string;value:string;hint:string}){
  const Draw = views.useView("effort");
  return <NaiveHost className="wb-menu-slot" node={h(WorkbenchTheme,null,{default:()=>Draw(s.label,s.value,s.hint)})}/>;
}
