import {nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import type {Actions,Catalog,Supplier} from "./contract";

export function useSupplierOrder(props:{view:Catalog;actions:Actions}){
  const box=ref<HTMLElement>();
  const drag=shallowRef<{id:number;pointer:number;from:number;down:number;scroll:number}>();
  const target=ref(-1),offset=ref(0),saving=ref(false),notice=ref("");
  let clientY=0,frame=0,keyboardBase:number[]|undefined;
  const ids=()=>props.view.suppliers.map(row=>row.id);
  const elements=()=>Array.from(box.value?.querySelectorAll<HTMLElement>("[data-provider]")||[]);
  const focus=(id:number)=>nextTick(()=>{
    const handle=box.value?.querySelector<HTMLElement>('[data-provider="'+id+'"] [data-handle]');
    handle?.focus({preventScroll:true});
    handle?.scrollIntoView({block:"nearest"});
  });
  async function persist(order:number[],id:number,keyboard:boolean){
    if(saving.value)return;
    saving.value=true;
    const ok=await props.actions.order(order);
    saving.value=false;
    notice.value=ok?"已移动到第 "+(order.indexOf(id)+1)+" 位":"保存顺序失败，已还原";
    if(keyboard)void focus(id);
  }
  function move(id:number,to:number,keyboard=false){
    const order=ids(),from=order.indexOf(id);
    if(from<0||to<0||to>=order.length||from===to)return;
    if(keyboard)keyboardBase??=order.slice();
    order.splice(from,1);
    order.splice(to,0,id);
    void persist(order,id,keyboard);
  }
  function stop(){
    drag.value=undefined;
    offset.value=0;
    target.value=-1;
    cancelAnimationFrame(frame);
    window.removeEventListener("keydown",escape,true);
  }
  function escape(e:KeyboardEvent){
    if(e.key!=="Escape")return;
    e.preventDefault();
    e.stopPropagation();
    stop();
  }
  // 以实际行高定位：不同字号、双行名称与动态滚动不再假定固定像素步长。
  function update(){
    const d=drag.value,el=box.value;
    if(!d||!el)return;
    const rect=el.getBoundingClientRect();
    const dy=Math.max(-12,Math.min(12,Math.min(0,clientY-rect.top-22)+Math.max(0,clientY-rect.bottom+22)));
    if(dy)el.scrollTop+=dy;
    const rows=elements();
    let idx=d.from;
    offset.value=clientY-d.down+el.scrollTop-d.scroll;
    for(const [i,row] of rows.entries()){
      if(i===d.from)continue;
      const r=row.getBoundingClientRect();
      if(i<d.from && clientY<r.top+r.height/2)idx=Math.min(idx,i);
      if(i>d.from && clientY>r.top+r.height/2)idx=Math.max(idx,i);
    }
    target.value=idx;
    if(dy)frame=requestAnimationFrame(update);
  }
  function start(e:PointerEvent,p:Supplier,index:number){
    if(!e.isPrimary||e.button!==0||saving.value||drag.value||!box.value)return;
    keyboardBase=undefined;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.value={id:p.id,from:index,pointer:e.pointerId,down:e.clientY,scroll:box.value.scrollTop};
    clientY=e.clientY;
    target.value=index;
    window.addEventListener("keydown",escape,true);
  }
  function track(e:PointerEvent){
    if(e.pointerId!==drag.value?.pointer)return;
    clientY=e.clientY;
    cancelAnimationFrame(frame);
    frame=requestAnimationFrame(update);
  }
  function drop(e:PointerEvent){
    const d=drag.value;
    if(!d||e.pointerId!==d.pointer)return;
    clientY=e.clientY;
    cancelAnimationFrame(frame);
    update();
    const to=target.value;
    stop();
    if(Math.abs(e.clientY-d.down)>3)move(d.id,to);
  }
  function key(e:KeyboardEvent,p:Supplier,index:number){
    if(e.key==="Enter"||e.key===" "){e.preventDefault();keyboardBase=undefined;return;}
    if(e.key!=="ArrowUp"&&e.key!=="ArrowDown"&&!(e.key==="Escape"&&keyboardBase))return;
    e.preventDefault();
    e.stopPropagation();
    if(saving.value)return;
    if(e.key==="Escape"&&keyboardBase){
      const order=keyboardBase;
      keyboardBase=undefined;
      void persist(order,p.id,true);
    }else move(p.id,index+(e.key==="ArrowDown"?1:-1),true);
  }
  watch(()=>ids().join(","),()=>{
    if(drag.value)stop();
    if(keyboardBase&&(ids().length!==keyboardBase.length||!ids().every(id=>keyboardBase!.includes(id))))keyboardBase=undefined;
  });
  onBeforeUnmount(stop);
  function blur(){if(!saving.value)keyboardBase=undefined;}
  return {box,drag,target,offset,notice,start,track,drop,stop,key,blur};
}
