import DadaEmpty from "../design/DadaEmpty.vue";
import {computed,h,nextTick,onBeforeUnmount,onMounted,ref,shallowRef} from "vue";
import {NButton,NInput} from "naive-ui";
import {api,type SessionOut,type ProjectOut} from "../../../client/src/api/client";
import {deskPage} from "./contract";
import {projectName} from "./projects";

// 快速入口只做单项恢复。批量管理跳往设置页；不复制永久删除/二次校验流程。
export default deskPage("NativeArchiveShelf",s=>{
  const pageSize=40;
  const rows=shallowRef<Array<SessionOut|ProjectOut>>([]),page=ref(1),query=ref("");
  const busy=ref(false),error=ref(""),notice=ref("");
  const text=(zh:string,en:string)=>s.language==="en"?en:zh;
  const catalog=computed(()=>rows.value.map(item=>{
    const session="status" in item;
    const label=session?(item.title||text("未命名任务","Untitled")):projectName(item);
    const id="#"+item.id,meta=session?id:item.path;
    return {item,label,session,meta,key:(session?"s":"p")+item.id,search:(label+" "+meta+" "+id).toLowerCase()};
  }));
  const filtered=computed(()=>{
    const term=query.value.trim().toLowerCase();
    return term?catalog.value.filter(x=>x.search.includes(term)):catalog.value;
  });
  const pages=computed(()=>Math.max(1,Math.ceil(filtered.value.length/pageSize)));
  let alive=true,root:HTMLElement|null=null;
  onBeforeUnmount(()=>{alive=false;});
  async function read(){
    const [sessions,projects]=await Promise.all([api.listSessions(undefined,true,{archivedOnly:true}),
      api.listProjects({include_archived:true})]);
    if(!alive)return;
    rows.value=[...projects.filter(x=>x.archived),...sessions.filter(x=>x.status==="archived")];
    page.value=Math.min(pages.value,page.value);
  }
  async function refresh(){
    if(busy.value)return;
    busy.value=true;error.value=notice.value="";
    try{await read();}
    catch(err){error.value=err instanceof Error&&err.message.trim()?err.message.trim():text("读取失败，之前的列表可能已过期。","Could not refresh the list. Check again before restoring.");}
    finally{busy.value=false;}
  }
  onMounted(refresh);
  async function recover(item:SessionOut|ProjectOut,index:number,open=false){
    if(busy.value||error.value||!rows.value.includes(item))return;
    busy.value=true;error.value=notice.value="";
    try{
      const session="status" in item;
      if(session){
        const saved=await api.updateSession(item.id,{status:"active"});
        if(saved?.id!==item.id||saved.status!=="active")throw Error();
      }else{
        const saved=await api.updateProject(item.id,{archived:false});
        if(saved?.id!==item.id||saved.archived!==false)throw Error();
      }
      await Promise.all([s.reload(),alive?read():Promise.resolve()]);
      if(!alive||s.route!=="archive")return;
      if(rows.value.some(x=>x.id===item.id&&("status" in x)===session))throw Error();
      if(session&&open&&s.sessions.some(x=>x.id===item.id)){
        s.selectSession(item.id);
        return;
      }
      notice.value=open?text("已恢复。请在项目下打开该任务。","Restored. Open the task from its project."):text("已恢复。","Restored.");
      await nextTick();
      const actions=root?.querySelectorAll<HTMLButtonElement>("article .restore-item");
      const target=actions?.[Math.min(index,actions.length-1)]||root?.querySelector("input");
      void nextTick(()=>{if(alive&&document.activeElement===document.body)target?.focus();});
    }catch(err){error.value=err instanceof Error&&err.message.trim()?err.message.trim():text("未确认恢复结果，请刷新后核对。","Could not verify the restore. Refresh to check.");}
    finally{busy.value=false;}
  }
  return ()=>{
    const items=filtered.value.slice((page.value-1)*pageSize,page.value*pageSize),locked=busy.value||!!error.value;
    return h("section",{class:"desk-log desk-archive","aria-busy":busy.value,
      ref:(el:unknown)=>{root=el instanceof HTMLElement?el:null;}},[
      h(NInput,{value:query.value,clearable:true,inputProps:{"aria-label":text("搜索已归档","Search archive")},
        placeholder:text("名称、路径或编号","Name, path or ID"),onUpdateValue:(v:string)=>{query.value=v;page.value=1;}}),
      h("div",{class:"desk-tools"},[
        h("span",{role:"status"},busy.value?text("正在读取…","Updating…"):notice.value+" "+filtered.value.length+text(" 项"," results")),
        h("div",{class:"desk-tools"},[
          h(NButton,{size:"small",secondary:true,disabled:busy.value,onClick:refresh},{default:()=>text("刷新","Refresh")}),
          h(NButton,{size:"small",secondary:true,disabled:busy.value,onClick:()=>s.openSettings("archive")},
            {default:()=>text("批量管理","Manage archive")}),
        ]),
      ]),
      error.value?h("p",{role:"alert"},error.value):!items.length&&!busy.value?h(DadaEmpty,{heading:query.value?
        text("没有匹配的归档","No matches"):text("尚无归档","Nothing archived"),size:"lg"}):null,
      pages.value>1&&h("nav",{class:"desk-tools","aria-label":text("归档分页","Archive pages")},[
        h(NButton,{size:"small",disabled:page.value<=1||busy.value,onClick:()=>page.value--},
          {default:()=>text("上一页","Previous")}),
        h("span",{role:"status"},page.value+" / "+pages.value),
        h(NButton,{size:"small",disabled:page.value>=pages.value||busy.value,onClick:()=>page.value++},
          {default:()=>text("下一页","Next")}),
      ]),
      ...items.map(({item,key,label,session,meta},i)=>h("article",{key,"aria-label":label},[
        h("div",[h("small",session?text("任务","Task"):text("项目","Project")),label,h("small",meta)]),
        h("div",{class:"desk-tools"},[
          h(NButton,{size:"small",class:"restore-item",disabled:locked,onClick:()=>void recover(item,i)},{default:()=>text("恢复","Restore")}),
          session&&h(NButton,{size:"small",secondary:true,disabled:locked,onClick:()=>void recover(item,i,true)},
            {default:()=>text("恢复并打开","Restore and open")}),
        ]),
      ])),
    ]);
  };
});
