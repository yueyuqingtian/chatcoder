/** 浮窗位置事务：拖动中只改内联坐标，只有对应 pointerup 能将位置交回宿主保存。 */
type Grip = Pick<PointerEvent,"clientX"|"clientY"|"pointerId">;
const EDGE=8;
const THRESHOLD=4;

export function dragMini(
  panel:HTMLElement, handle:HTMLElement, start:Grip,
  done:(moved:boolean,rect?:DOMRect)=>void,
){
  const id=start.pointerId;
  const frame=panel.getBoundingClientRect();
  const {left,right,top,bottom}=panel.style;
  const {clientX:x,clientY:y}=start;
  let moved=false,active=true;
  const clamp=(v:number,max:number)=>Math.max(EDGE,Math.min(v,max-EDGE));

  function finish(commit:boolean){
    if(!active)return;
    active=false;
    // 脱离工具栏的胶囊，仅在拖动中是 fixed，撤掉 is-dragging 前取坐标。
    const target=commit&&moved?panel.getBoundingClientRect():undefined;
    window.removeEventListener("blur",cancel);
    window.removeEventListener("keydown",key,true);
    handle.removeEventListener("lostpointercapture",lost);
    handle.removeEventListener("pointercancel",lost);
    if(moved){
      Object.assign(panel.style,{left,right,top,bottom});
      panel.classList.remove("is-dragging");
    }
    if(handle.hasPointerCapture(id))handle.releasePointerCapture(id);
    done(moved||!commit,target);
  }
  function cancel(){finish(false)}
  function lost(e:PointerEvent){if(id===e.pointerId)cancel()}
  function key(e:KeyboardEvent){
    if(e.key!=="Escape"||e.defaultPrevented||e.isComposing||e.keyCode===229)return;
    e.preventDefault();
    e.stopPropagation();
    cancel();
  }
  function move(e:Grip){
    if(!active||id!==e.pointerId)return;
    const dx=e.clientX-x,dy=e.clientY-y;
    if(!moved&&Math.hypot(dx,dy)<THRESHOLD)return;
    if(!moved){
      moved=true;
      panel.classList.add("is-dragging");
    }
    panel.style.left=clamp(frame.left+dx,window.innerWidth-frame.width)+"px";
    panel.style.top=clamp(frame.top+dy,window.innerHeight-frame.height)+"px";
    panel.style.right="auto";
    panel.style.bottom="auto";
  }
  function up(e:Grip){if(id===e.pointerId)finish(true)}
  handle.setPointerCapture(id);
  window.addEventListener("blur",cancel);
  window.addEventListener("keydown",key,true);
  handle.addEventListener("lostpointercapture",lost);
  handle.addEventListener("pointercancel",lost);
  return {cancel,move,up};
}
