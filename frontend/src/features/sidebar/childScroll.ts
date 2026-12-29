import {nextTick,onBeforeUnmount,ref,watch,type Ref} from "vue";

type Owner={project:number;parent:number;child:number;marks:{project:string;parent:string;child:string}};
type Position={bottom:boolean;id:string;delta:number;top:number};
const memories=new WeakMap<object,Map<string,Position>>();
const address=(o:Owner|null)=>o?JSON.stringify([o.project,o.parent,o.child,o.marks.project,o.marks.parent,o.marks.child]):"";
// 按工作台实例和实体代次保存少量阅读位置，不存正文或跨重启偏好。
export function useChildScroll(host:object,owner:Readonly<Ref<Owner|null>>,status:Readonly<Ref<string>>){
 const viewport=ref<HTMLElement>(),content=ref<HTMLElement>();
 let mem=memories.get(host);if(!mem){mem=new Map();memories.set(host,mem);}const saved=mem;
 let active="",pending=true,stamp=0,frame=0,observer:ResizeObserver|undefined,appliedTop=-1;
 const key=()=>address(owner.value);
 const remaining=(el:HTMLElement)=>el.scrollHeight-el.clientHeight-el.scrollTop;
 function first(el:HTMLElement){
   const rows=content.value?.querySelectorAll<HTMLElement>(".child-row[data-message-id]");if(!rows?.length)return;
   const top=el.getBoundingClientRect().top;let lo=0,hi=rows.length;
   while(lo<hi){const mid=(lo+hi)>>>1;if(rows[mid].getBoundingClientRect().bottom<=top)lo=mid+1;else hi=mid;}
   return rows[Math.min(lo,rows.length-1)];
 }
 function remember(){
   const el=viewport.value;if(!el||!el.clientHeight||pending||!active||active!==key()||status.value!=="ready")return;
   const hit=first(el),top=el.getBoundingClientRect().top;
   saved.delete(active);saved.set(active,{bottom:remaining(el)<=2,id:hit?.dataset.messageId??"",
     delta:hit?hit.getBoundingClientRect().top-top:0,top:el.scrollTop});
   if(saved.size>64)saved.delete(saved.keys().next().value!);
 }
 function current(){return !!active&&active===key()&&status.value==="ready";}
 function place(){
   const el=viewport.value;if(!el||!el.clientHeight||!current())return;
   const pos=saved.get(active);let top=el.scrollHeight;
   if(pos&&!pos.bottom){
     // 消息锚点优先；该实体找不到原消息时才在自己的已读区域内按像素回退。
     const row=pos.id&&content.value?.querySelector<HTMLElement>('[data-message-id="'+CSS.escape(pos.id)+'"]');
     top=row?el.scrollTop+row.getBoundingClientRect().top-el.getBoundingClientRect().top-pos.delta:pos.top;
   }
   el.scrollTop=top;appliedTop=el.scrollTop;pending=false;remember();
 }
 function schedule(){
   const id=stamp;cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>{if(id===stamp&&current())place();});
 }
 function userIntent(){if(current()&&!pending){++stamp;cancelAnimationFrame(frame);appliedTop=-1;}}
 function onScroll(){
   const el=viewport.value;if(!el||pending||!current())return;
   if(appliedTop>=0&&Math.abs(el.scrollTop-appliedTop)<.5){appliedTop=-1;return;}
   appliedTop=-1;remember();
 }
 watch([()=>key(),()=>status.value],([k,state])=>{
   ++stamp;cancelAnimationFrame(frame);observer?.disconnect();observer=undefined;active=k;pending=true;appliedTop=-1;
   if(k&&state==="error")saved.delete(k);
   if(!k||state!=="ready")return;
   const token=stamp;void nextTick(()=>{
     if(token!==stamp||!current())return;place();
     if(typeof ResizeObserver!=="undefined"&&viewport.value&&content.value){
       observer=new ResizeObserver(()=>{if(active===key()&&current())schedule();});
       observer.observe(content.value);observer.observe(viewport.value);
     }
   });
 },{immediate:true,flush:"sync"});
 onBeforeUnmount(()=>{remember();++stamp;cancelAnimationFrame(frame);observer?.disconnect();});
 return {viewport,content,userIntent,onScroll};
}
