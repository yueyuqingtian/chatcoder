/** 所有侧栏行共享同一提示实现，悬停退出、滚动、菜单和卸载都不能遗留门户。 */
import { h,ref,watch,onBeforeUnmount } from "vue";
import { NTooltip } from "naive-ui";
import { WorkbenchTheme } from "../theme";

export type Glyph={d:string;name:string;size:number;stroke:number};
export function glyph({d,name,size,stroke}:Glyph){
  return h("svg",{class:"ic ic-"+name,width:size,height:size,viewBox:"0 0 24 24",
    fill:"none",stroke:"currentColor","stroke-width":stroke,"stroke-linecap":"round",
    "stroke-linejoin":"round","aria-hidden":"true"},
  [h("path",{d,"stroke-width":name==="more-horizontal"?3:undefined})]);
}

export function rowTip(blocked:()=>boolean){
    // 只有悬停/键盘停留时才创建浮层，列表首绘不为每个按钮安装定位观察器。
    const tip=ref<{x:number;y:number;text:string}>();
    let timer:number|undefined;
    function exit(){
      if(timer!==undefined){window.clearTimeout(timer);timer=undefined;}
      tip.value=undefined;
      window.removeEventListener("scroll",exit,true);
      window.removeEventListener("resize",exit);
      window.removeEventListener("keydown",escape,true);
    }
    function escape(e:KeyboardEvent){if(e.key==="Escape")exit();}
    function help(text:string){
      const enter=(e:Event)=>{
        exit();
        const element=e.currentTarget as HTMLElement;
        if(blocked())return;
        window.addEventListener("scroll",exit,true);
        window.addEventListener("resize",exit);
        window.addEventListener("keydown",escape,true);
        timer=window.setTimeout(()=>{
          timer=undefined;
          if(!element.isConnected||blocked())return exit();
          const box=element.getBoundingClientRect();
          if(box.bottom<=0||box.top>window.innerHeight)return exit();
          tip.value={x:box.left+box.width/2,y:box.top,text};
        },380);
      };
      return {onPointerenter:enter,onPointerleave:exit,onFocus:enter,onBlur:exit,onPointerdown:exit};
    }
    onBeforeUnmount(exit);
    watch(blocked,open=>{if(open)exit();});
    function overlay(){
      const note=tip.value;
      return note&&h(WorkbenchTheme,null,{default:()=>h(NTooltip,{
          x:note.x,y:note.y,trigger:"manual",show:true,placement:"top",animated:false,
          style:{maxWidth:"min(360px,85vw)",overflowWrap:"anywhere",pointerEvents:"none"},
        },{default:()=>note.text})});
    }
    return {help,exit,overlay};
}
