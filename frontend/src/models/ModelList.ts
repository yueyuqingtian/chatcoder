import {computed,nextTick,ref,shallowRef,watch} from "vue";
import {pageSize,pickRange,type Actions,type Catalog,type Item} from "./contract";
type Editor={type:"scan"} | {type:"model";item?:Item} | {type:"batch";items:Item[]};

export function useModelList(props:{view:Catalog;actions:Actions}){
   const batch=ref(false),query=ref(""),page=ref(1),section=ref<HTMLElement>();
   const picked=shallowRef(new Set<number>()),pending=ref(new Map<number,boolean>());
   const editor=shallowRef<Editor>();
   const rows=computed(()=>props.view.items);
   const enabled=computed(()=>rows.value.reduce((n,item)=>n+Number(pending.value.get(item.id)??item.active),0));
   const filtered=computed(()=>{
     const term=query.value.toLocaleLowerCase().trim();
     return term?rows.value.filter(row=>row.name.toLocaleLowerCase().includes(term)):rows.value;
   });
   const selected=computed(()=>rows.value.filter(m=>picked.value.has(m.id)));
   const count=computed(()=>filtered.value.reduce((n,m)=>n+Number(picked.value.has(m.id)),0));
   const start=computed(()=>(page.value-1)*pageSize);
   let anchor:number|null=null;
   watch(rows,list=>{
     if(picked.value.size){
       const keep=new Set(list.map(m=>m.id));
       picked.value=new Set([...picked.value].filter(id=>keep.has(id)));
     }
     if(!list.length)batch.value=false;
     anchor=null;
   });
   watch(query,()=>{page.value=1;anchor=null;});
   watch(filtered,list=>{page.value=Math.max(1,Math.min(page.value,Math.ceil(list.length/pageSize)));});
   function flipBatch(){
     picked.value=new Set();
     anchor=null;
     batch.value=!batch.value;
   }
   function all(value:boolean){
     const next=new Set(picked.value);
     filtered.value.forEach(m=>value?next.add(m.id):next.delete(m.id));
     picked.value=next;
     anchor=null;
   }
   function more(key:string){
     anchor=null;
     if(key==="remove"){
       if(selected.value.length)props.actions.remove(selected.value.map(m=>m.id),true);
     }else{
       const active=key==="active";
       picked.value=new Set(key==="clear"?[]:filtered.value.filter(m=>m.active===active).map(m=>m.id));
     }
   }
   function pick(index:number,range:boolean){
     picked.value=pickRange(filtered.value,picked.value,anchor,index,range);
     anchor=index;
   }
   async function activate(item:Item,value:boolean){
     if(pending.value.has(item.id))return;
     pending.value.set(item.id,value);
     try{await props.actions.toggle(item.id,value);}
     finally{pending.value.delete(item.id);}
   }

    function go(v:number){
      page.value=v;
      void nextTick(()=>section.value?.scrollIntoView({block:"start"}));
    }
  const menu=computed(()=>{
    const n=selected.value.length;
    return [
      {key:"active",label:"勾选全部已启用"},
      {key:"inactive",label:"勾选全部已停用"},
      {key:"clear",label:"清空已选",disabled:!n},
      {type:"divider" as const,key:"divider"},
      {key:"remove",label:"删除所选（"+n+"）",disabled:!n,props:{style:{color:"var(--error)"}}},
    ];
  });
  const menuOpen=ref(false);
  function close(){editor.value=undefined;}
  return {section,batch,query,page,picked,pending,editor,rows,enabled,filtered,selected,count,start,
    menu,menuOpen,more,flipBatch,all,pick,activate,go,close};
}
