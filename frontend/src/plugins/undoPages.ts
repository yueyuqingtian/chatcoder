/** 限制同时挂载的行数；导航只换可读片段，不修改宿主回滚勾选、冲突结果或确认范围。 */
import { h,nextTick,type Ref } from "vue";
import { NButton } from "naive-ui";
import { glyph } from "../design/glyph";

export function pageRail(page:Ref<number>,total:number,limit:number,name:string,changed:()=>void){
  if(total<=limit)return null;
  const last=Math.ceil(total/limit)-1;
  const label=(command:string)=>name==="差异"?command+name:name+command;
  const rootClass=name==="差异"?"rb-lines-navigation":"rb-files-navigation";
  const step=(jump:number)=>jump<0?"M15 5l-7 7 7 7":"M9 5l7 7-7 7";
  const end=(jump:number)=>jump<0?"M17 5l-7 7 7 7M6 5v14":"M7 5l7 7-7 7M18 5v14";
  const button=(to:number,cmd:string,icon:string,key:string)=>{
    const target=Math.max(0,Math.min(last,to));
    return h(NButton,{size:"small",quaternary:true,class:"rb-page-action",attrType:"button",
      "data-page":key,"aria-label":label(cmd),disabled:target===page.value,
      onClick:(ev:MouseEvent)=>{
        if(target===page.value||!(ev.currentTarget instanceof HTMLElement))return;
        const current=ev.currentTarget;
        const root=current.closest<HTMLElement>("nav");
        page.value=target;
        changed();
        void nextTick(()=>{
          if(!root?.isConnected)return;
          const other=root.querySelector<HTMLButtonElement>(target===last?'[data-page="prev"]':'[data-page="next"]');
          if(current.matches(":disabled"))other?.focus({preventScroll:true});
          else current.focus({preventScroll:true});
          root.scrollIntoView({block:"nearest",inline:"nearest"});
        });
      },
    },{default:()=>glyph("",15,icon)});
  };
  return h("nav",{class:["rb-page-rail",rootClass],"aria-label":name+"翻页"},[
    button(0,"首页",end(-1),"first"),
    button(page.value-1,"上一页",step(-1),"prev"),
    h("span",{role:"status","aria-live":"polite"},(page.value*limit+1)+"–"+Math.min((page.value+1)*limit,total)+" / "+total),
    button(page.value+1,"下一页",step(1),"next"),
    button(last,"末页",end(1),"last"),
  ]);
}
