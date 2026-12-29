import {nextTick, onBeforeUnmount, onMounted, useTemplateRef, watch, type ComputedRef, type Ref} from "vue";
import type {VirtualListInst} from "naive-ui";
import type {NativeScope} from "../native/scope";

type Item={id:string;project:{id:number};session?:{id:number};count:number;bucket?:string;kind?:string;more?:string};
const keys=["Home","End","PageUp","PageDown","ArrowUp","ArrowDown","ArrowLeft","ArrowRight"];
// 导航只移动焦点；Enter/空格仍由真实按钮处理。列表超过 80 项时先唤起窗口，再对齐目标。
export function sideFocus(s:NativeScope,items:ComputedRef<Item[]>,folds:Ref<Set<number>>){
  const host=useTemplateRef<HTMLElement>("host"),list=useTemplateRef<VirtualListInst>("list");
  let frame=0;
  function focusAt(index:number,focus=false){
    cancelAnimationFrame(frame);
    const item=items.value[index],start=document.activeElement;
    if(!host.value||!item||host.value.closest("[inert]"))return;
    list.value?.scrollTo({index,debounce:false});
    function arrive(left:number){
      const root=host.value;
      if(!root||root.closest("[inert]"))return;
      const button=root.querySelector<HTMLElement>('[data-side-key="'+item.id+'"] :is(.desk-open,.sb-more-btn)');
      if(!button){
        if(left>0)frame=requestAnimationFrame(()=>arrive(left-1));
        return;
      }
      if(focus&&document.activeElement!==start&&document.activeElement!==document.body)return;
      button.scrollIntoView({block:"nearest",inline:"nearest"});
      if(focus)button.focus({preventScroll:true});
    }
    frame=requestAnimationFrame(()=>arrive(3));
  }
  function reveal(){
    if(s.route!=="chat"&&s.route!=="home")return;
    const i=items.value.findIndex(x=>s.route==="chat"?x.session?.id===s.sessionId:x.id==="project-"+s.projectId);
    if(i>=0)focusAt(i);
  }
  watch(()=>s.sessionId,()=>{if(s.projectId!=null)folds.value.delete(s.projectId);});
  watch(()=>[s.sessionId,s.projectId,s.route],reveal,{flush:"post"});
  onMounted(()=>void nextTick(reveal));
  onBeforeUnmount(()=>cancelAnimationFrame(frame));
  function eDirection(key:string,delta:number){return key==="Home"?1:key==="End"?-1:delta<0?-1:1;}
  function keydown(event:KeyboardEvent){
    const button=event.target;
    if(event.isComposing||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||event.defaultPrevented||
        !(button instanceof HTMLElement)||!button.matches(".desk-open,.sb-more-btn")||!keys.includes(event.key))return;
    const id=button.closest<HTMLElement>("[data-side-key]")?.dataset.sideKey;
    const rows=items.value,at=rows.findIndex(x=>x.id===id);
    if(at<0)return;
    event.preventDefault();
    event.stopPropagation();
    const step=Math.max(1,Math.floor((host.value?.clientHeight||0)/35)-1);
    const row=rows[at],project=row.project.id;
    let to=at;
    switch(event.key){
      case "Home":to=0;break;
      case "End":to=rows.length-1;break;
      case "PageUp":to-=step;break;
      case "PageDown":to+=step;break;
      case "ArrowUp":to--;break;
      case "ArrowDown":to++;break;
      case "ArrowLeft":
        if(row.session)to=rows.findIndex(x=>x.id==="project-"+project);
        else if(row.count)folds.value.add(project);
        break;
      case "ArrowRight":
        if(!row.session&&row.count&&!folds.value.delete(project))to++;
        break;
    }
    const navigable=(i:number)=>!!rows[i]&&(rows[i].kind==="session"||rows[i].kind==="project"||!!rows[i].more);
    let index=Math.max(0,Math.min(to,rows.length-1));
    const stepTo=eDirection(event.key,index-at);
    while(index>=0&&index<rows.length&&!navigable(index))index+=stepTo;
    if(index<0||index>=rows.length)return;
    void nextTick(()=>focusAt(index,true));
  }
  return {host,list,keydown};
}
