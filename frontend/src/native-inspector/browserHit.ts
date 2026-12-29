// plan-flow22-1 在网页坐标系命中，按视口比例映射回标注层，避免页面缩放和高分屏偏移。
export type BrowserHit={
  selector:string; text:string; width:number; height:number; left:number; top:number;
  display:string; font:string; color:string; background:string;
  box:{x:number;y:number;w:number;h:number};
};
export function hitScript(x:number,y:number){
  if(!Number.isFinite(x)||!Number.isFinite(y))throw Error();
  return `(()=>{
    const w=innerWidth,h=innerHeight;
    const el=document.elementFromPoint(Math.min(w-1,w*${x}),Math.min(h-1,h*${y}));
    const blocked='input,textarea,select,[contenteditable],[role=textbox],iframe,object,embed';
    if(!el||el.closest(blocked)||el===document.body||el===document.documentElement)return;
    const r=el.getBoundingClientRect(),s=getComputedStyle(el);
    if(!r.width||!r.height)return;
    const tag=el.localName, id=el.id?('#'+CSS.escape(el.id)):'';
    const cls=Array.from(el.classList).slice(0,3).map(c=>'.'+CSS.escape(c)).join('');
    const text=el.querySelector(blocked)?'':(el.getAttribute('aria-label')||el.innerText||el.getAttribute('alt')||'');
    return {selector:(tag+id+cls).slice(0,170),text:text.trim().slice(0,160),
      width:Math.round(r.width),height:Math.round(r.height),left:Math.round(r.x),top:Math.round(r.y),
      display:s.display,font:s.fontSize,color:s.color,background:s.backgroundColor,
      box:{x:r.x/w,y:r.y/h,w:r.width/w,h:r.height/h}};
  })()`;
}
export function parseHit(raw:BrowserHit|undefined,redact:(text:string)=>string):BrowserHit|undefined{
  if(!raw?.box||![raw.box.x,raw.box.y,raw.box.w,raw.box.h,raw.width,raw.height,raw.left,raw.top].every(Number.isFinite))return;
  const clean=(value:unknown)=>typeof value==="string"?redact(value.slice(0,180)):"";
  return {selector:clean(raw.selector),text:clean(raw.text),width:raw.width,height:raw.height,left:raw.left,top:raw.top,
    display:clean(raw.display),font:clean(raw.font),color:clean(raw.color),background:clean(raw.background),box:raw.box};
}
export function describeHit(v:BrowserHit){
  return [v.selector,v.text,`位置 (${v.left}, ${v.top})，尺寸 ${v.width} × ${v.height}px`,
    `布局 ${v.display}，字体 ${v.font}，文字色 ${v.color}，背景色 ${v.background}`].filter(Boolean).join(" · ");
}
