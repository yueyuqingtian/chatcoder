import {computed,defineComponent,h,nextTick,onMounted,onBeforeUnmount,ref,shallowRef,watch,type PropType} from "vue";
import {NButton,NDropdown,NModal} from "naive-ui";
import {canForkActive,checkForkReceipt,newForkId} from "../native-stream/forkSession";
import {forkHistoryOwner,sameForkOwner,type ForkOwner} from "../native-stream/forkHistory";
import {ForkHistoryDialog} from "./forkHistoryDialog";
import {api} from "../../../client/src/api/client";
import {createFields} from "../workspace-dialogs/Tree";
import {SessionHeading,type Heading} from "../plugins/titleBar";
import {glyph} from "../design/glyph";
import HeadingTools from "./HeadingTools.vue";
import type {NativeScope} from "./scope";

export const NativeHeading=defineComponent({
  name:"NativeHeading",
  props:{scope:{type:Object as PropType<NativeScope>,required:true}},
  setup({scope:s}){
    const owner=computed(()=>s.route==="chat"?s.sessions.find(x=>x.id===s.sessionId):undefined);
    const project=computed(()=>s.projects.find(x=>x.id===(owner.value?.project_id??s.projectId)));
    const tree=ref<{sid:number;branch:string;error:string|null}|null>(null);
    const prompt=ref<{id:number;name:string}|null>(null);
    const forkPrompt=ref<number|null>(null),forkFailure=ref(false);
    const forkTickets=new Map<number,{id:string;known:Set<number>}>();
    const forkSending=new Set<number>();
    const editing=ref<number|null>(null);
    const historyOpen=shallowRef<ForkOwner>();
    const historyOwner=computed(()=>forkHistoryOwner(owner.value,s.projectId));
    watch(historyOwner,next=>{
      if(historyOpen.value&&!sameForkOwner(historyOpen.value,next))historyOpen.value=undefined;
    },{flush:"sync"});
    function closeHistory(current:ForkOwner){
      if(!sameForkOwner(historyOpen.value,current))return;
      historyOpen.value=undefined;
      void nextTick(()=>{
        if(historyOpen.value||!sameForkOwner(historyOwner.value,current)||document.activeElement!==document.body)return;
        root.value?.querySelector<HTMLButtonElement>(".titlebar-more-btn")?.focus({preventScroll:true});
      });
    }
    const showSearch=ref(false);
    let configured=false;
    function preference(event:Event){
      const value=(event as CustomEvent).detail?.showMessageSearch;
      if(typeof value==="boolean"){configured=true;showSearch.value=value;}
    }
    onMounted(()=>{
      window.addEventListener("chatcoder:global-settings",preference);
      void api.getGlobalSettings().then(v=>{if(!configured)showSearch.value=v.show_message_search===true;}).catch(()=>{});
    });
    onBeforeUnmount(()=>{
      configured=true;
      window.removeEventListener("chatcoder:global-settings",preference);
    });
    const busy=ref(false),root=ref<HTMLElement>();
    let epoch=0;
    watch(()=>[s.route,s.sessionId],()=>{epoch++;tree.value=null;editing.value=null;prompt.value=null;forkPrompt.value=null;forkFailure.value=false;busy.value=false;},{flush:"sync"});
    function refocus(){
      void nextTick(()=>root.value?.querySelector<HTMLButtonElement>(".titlebar-more-btn")?.focus({preventScroll:true}));
    }
    async function change(id:number,action:"archive"|"pin"|"rename",title?:string){
      const row=owner.value;
      if(row?.id!==id||busy.value||action==="archive"&&row.has_running)return;
      const operation=epoch;
      busy.value=true;
      try{
        const updated=await api.updateSession(id,action==="archive"?{status:"archived"}:action==="pin"?{pinned:!row.pinned}:{title});
        if(!updated||updated.id!==id||
           action==="archive"&&updated.status!=="archived"||
           action==="pin"&&updated.pinned!==!row.pinned||
           action==="rename"&&updated.title!==title)throw Error(s.language==="en"?
             "The server did not confirm this change.":"服务未确认这项更改，已保留原值。");
        if(action==="archive"){
          s.afterArchive?.(id);
        }else{
          s.sessions=s.sessions.map(x=>x.id!==id?x:action==="pin"?{...x,pinned:updated.pinned}:{...x,title:updated.title});
        }
      }catch(e){if(operation===epoch)s.notify(e instanceof Error?e.message:"未保存更改");}
      finally{if(operation===epoch){busy.value=false;prompt.value=null;}}
    }
    async function fork(id:number){
      const source=owner.value;
      if(source?.id!==id||!canForkActive(source,s.projectId)||busy.value||forkSending.has(id))return;
      const at=epoch;
      let ticket=forkTickets.get(id);
      if(!ticket){
        // A response can be lost after SQLite commits. A later explicit retry of this request
        // uses the same id, rather than silently creating a second conversation.
        if(forkTickets.size>=128){
          s.notify(s.language==="en"?"Too many unconfirmed branches. Check the task list first.":"待核实分支过多，请先查看任务列表。");
          return;
        }
        ticket={id:newForkId(),known:new Set(s.sessions.map(x=>x.id))};
        forkTickets.set(id,ticket);
      }
      busy.value=true;forkFailure.value=false;forkSending.add(id);
      try{
        const child=await api.forkSession(id,ticket.id);
        if(!checkForkReceipt(source,child,ticket.known))throw Error("unexpected branch receipt");
        forkTickets.delete(id);
        if(at!==epoch||owner.value?.id!==id||source.project_id!==s.projectId)return;
        s.sessions=[child,...s.sessions.filter(x=>x.id!==child.id)];
        forkPrompt.value=null;
        s.selectSession(child.id);
      }catch{
        if(at===epoch&&owner.value?.id===id)forkFailure.value=true;
      }finally{
        forkSending.delete(id);
        if(at===epoch)busy.value=false;
      }
    }
    // plan-mid1-1 会话级工作树与项目级工作树的宿主不同。弹窗和提交都绑定打开时的会话。
    async function createTree(){
      const target=tree.value,row=owner.value,version=epoch;
      if(!target||busy.value||!row||target.sid!==row.id||row.project_id!==s.projectId||
        row.worktree_path||row.side_parent_id!=null)return;
      if(s.profile?.git===false){target.error="当前工作区未启用 Git，无法创建工作树。";return;}
      if(row.has_running){target.error="请等当前任务结束后再切换工作树。";return;}
      busy.value=true;target.error=null;
      try{
        const receipt=await api.createWorktree(row.id,target.branch.trim()||undefined);
        if(version!==epoch||owner.value?.id!==target.sid)return;
        if(!receipt.ok||!receipt.path)throw new Error("未收到工作树路径，请刷新会话后核对。");
        tree.value=null;
        try{await s.reload();}catch{if(version===epoch)s.notify("工作树已创建，刷新会话失败。");}
      }catch(e){if(version===epoch)target.error=e instanceof Error?e.message:"创建工作树失败，请刷新会话核对。";}
      finally{if(version===epoch)busy.value=false;}
    }
    return ()=>{
      const renderEpoch=epoch, row=owner.value,workspace=project.value,en=s.language==="en",id=row?.id;
      const name=workspace?.name?.trim()||workspace?.path.split(/[\\/]/).filter(Boolean).at(-1)||workspace?.path;
      const title=s.route==="settings"?"":
        s.route==="chat"?row?.title||s.t("titlebar.new_task"):s.route==="home"?s.t("titlebar.new_task"):
        ({market:en?"Extensions":"拓展",collaboration:en?"Team":"协作",scheduled:en?"Automations":"自动化",
          archive:en?"Archive":"已归档"} as const)[s.route];
      function openProject(target:"explorer"|"vscode"|"terminal"){
        if(!workspace?.path||workspace.id!==project.value?.id||id!==owner.value?.id||epoch!==renderEpoch)return;
        // plan-fix24-9：桌面端优先走 Electron IPC（openInApp）携带真实宿主环境与探测缓存，避免绕行隔离 Rust 进程报「未找到 VS Code 或启动失败」。
        const desktop=(window as unknown as {chatcoderAPI?:{openInApp?:(t:string,p:string)=>Promise<{ok?:boolean;error?:string}>}}).chatcoderAPI;
        if(desktop?.openInApp){
          void desktop.openInApp(target,workspace.path).then(r=>{
            if(!r?.ok)s.notify(r?.error||(en?"Could not open external app.":"无法打开外部应用。"));
          }).catch(e=>s.notify(e instanceof Error?e.message:String(e)));
          return;
        }
        void api.openPathOnHost(workspace.path,target,{project_id:workspace.id,session_id:id}).then(r=>{
          if(!r?.ok)s.notify(r?.error||(en?"Could not open external app.":"无法打开外部应用。"));
        }).catch(e=>s.notify(e instanceof Error?e.message:String(e)));
      }
      const model:Heading={
        title,project:(row||s.route==="home")&&workspace&&name?{label:name,path:workspace.path}:undefined,
        branch:row?.worktree_path||undefined,
        worktree:{hint:"在独立工作树中继续本会话，改动只落在该工作树分支上",label:en?"Worktree":"工作树",
          open:row&&workspace&&!row.worktree_path&&row.side_parent_id==null?()=>{
            if(!busy.value&&owner.value?.id===row.id)tree.value={sid:row.id,branch:"",error:null};
          }:undefined},
        rename:{label:en?"Rename task":"重命名任务",initial:id!=null&&editing.value===id?title:null,
          end(value,key){
            if(!id||editing.value!==id||owner.value?.id!==id)return;
            editing.value=null;
            if(value&&value!==title){
              const stamp=epoch;
              // 保存期间「任务操作」不可聚焦；只在键盘提交、回执仍属当前任务且焦点未移往别处时还焦。
              void change(id,"rename",value).then(()=>{
                if(!key||stamp!==epoch||owner.value?.id!==id)return;
                if(!document.activeElement||document.activeElement===document.body)refocus();
              });
            }else if(key)refocus();
          }},
      };
      const question=prompt.value,history=historyOpen.value,target=tree.value;
      const invalid=!!target?.branch.trim()&&!/^[a-zA-Z0-9._/-]+$/.test(target.branch.trim());
      return h("div",{class:"titlebar native-title",ref:root},[
        h("div",{class:"titlebar-workspace","data-session":id?"current":undefined},[
          h("div",{class:"wb-pass wb-title-mount","data-title-renderer":"vue"},[s.route!=="settings"&&h(SessionHeading,{key:id??s.route,model})]),
          row&&editing.value===null?h(NDropdown,{
            trigger:"click",placement:"bottom-start",
            options:[
              {label:en?"Rename":"重命名",key:"rename",icon:()=>glyph("",14,"M4 17 16 5a2 2 0 0 1 3 3L7 20H4Zm10-10 3 3")},
              ...(s.openGoal?[{label:row.goal_status==="active"?(en?"Task goal · Active":"任务目标 · 进行中"):
                (en?"Task goal":"任务目标"),key:"goal",icon:()=>glyph("",14,"M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm0-4a6 6 0 1 0 0-12 6 6 0 0 0 0 12Zm0-4a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z")}]:[]),
              ...(showSearch.value?[{label:en?"Find messages · Ctrl+F":"查找消息 · Ctrl+F",key:"find",icon:()=>glyph("",14,"M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35")}]:[]),
              {label:en?"Branch conversation":"创建会话分支",key:"fork",disabled:!canForkActive(row,s.projectId),icon:()=>glyph("",14,"M6 3v12m12-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm12-12a9 9 0 0 1-9 9")},
              ...(historyOwner.value?[{label:en?"Branch history":"分支历史",key:"fork-history",icon:()=>glyph("",14,"M3 12a9 9 0 1 0 3-6.7L3 8m0-5v5h5m4-1v5l3 2")}]:[]),
              {label:row.pinned?(en?"Unpin":"取消置顶"):(en?"Pin":"置顶"),key:"pin",icon:()=>glyph("",14,"M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z")},
              {type:"divider",key:"div-arch"},
              {label:en?"Archive":"归档",key:"archive",disabled:!!row.has_running,icon:()=>glyph("",14,"M3 4h18v4H3zM5 8v12h14V8m-9 4h4")},
            ],
            onSelect:(key:string)=>{
              if(owner.value?.id!==row.id||busy.value)return;
              if(key==="rename")editing.value=row.id;
              if(key==="goal")s.openGoal?.(row.id,root.value?.querySelector(".titlebar-more-btn")??null);
              if(key==="find"&&showSearch.value)void nextTick(()=>{
                if(owner.value?.id!==row.id)return;
                root.value?.querySelector<HTMLButtonElement>(".titlebar-more-btn")?.focus({preventScroll:true});
                window.dispatchEvent(new Event("chatcoder:find-messages"));
              });
              if(key==="fork"&&canForkActive(row,s.projectId)){
                forkFailure.value=false;forkPrompt.value=row.id;
              }
              if(key==="fork-history"&&historyOwner.value?.id===row.id)historyOpen.value=historyOwner.value;
              if(key==="pin")void change(row.id,"pin");
              if(key==="archive"&&!row.has_running)prompt.value={id:row.id,name:title};
            },
          },{default:()=>h(NButton,{class:"titlebar-btn titlebar-more-btn",disabled:busy.value,quaternary:true,
            "aria-label":en?"Session actions":"会话操作",size:"small"},{default:()=>glyph("",16,"M4 12h.1M12 12h.1M20 12h.1")})}):null,
        ]),
        h("div",{class:"titlebar-mid"}),
        workspace?.path&&(row||s.route==="home")&&h(HeadingTools,{
          key:workspace.id+":"+workspace.path+":"+(id??"home"),en,
          onOpen:openProject,onToggleTerminal:()=>s.openPanel(s.panel==="terminal"?"":"terminal"),
        }),
        target&&target.sid===row?.id&&h(NModal,{show:true,preset:"dialog",title:"创建工作树",
          positiveText:"创建工作树",negativeText:"取消",loading:busy.value,
          positiveButtonProps:{disabled:invalid||busy.value},
          onUpdateShow:(show:boolean)=>{if(!show&&!busy.value)tree.value=null;},
          onPositiveClick:()=>{if(!invalid)void createTree();return false;},
          content:()=>createFields({explain:"为「"+title+"」切换到独立工作树。后续改动只落在新分支上，主工作区保持不变。",
            withName:false,showRepos:false,loading:false,multi:false,noRepo:false,nothingPicked:false,
            single:null,rows:null,picked:new Set<string>(),toggle(){},name:"",edit(){},branch:target.branch,invalid,
            busy:busy.value,changeBranch(value){target.branch=value;target.error=null;},base:"HEAD",
            error:target.error,readFailed:false,retry(){}})}),
        history&&sameForkOwner(history,historyOwner.value)&&h(ForkHistoryDialog,{
          key:history.id+":"+history.projectId+":"+history.parentId,scope:history,en,
          owns:()=>sameForkOwner(history,historyOpen.value)&&sameForkOwner(history,historyOwner.value),
          onClose:()=>closeHistory(history),
        }),
        forkPrompt.value!==null&&h(NModal,{show:true,preset:"dialog",
          title:en?"Create a conversation branch?":"创建会话分支？",
          positiveText:forkFailure.value?(en?"Check again":"再次核对"):(en?"Create branch":"创建分支"),
          negativeText:en?"Cancel":"取消",loading:busy.value,positiveButtonProps:{disabled:!canForkActive(row,s.projectId)},
          content:forkFailure.value?
            (en?"Could not verify the branch. Checking again uses the same request and will not make a duplicate.":
              "未能核实分支。再次核对会沿用原请求，不会重复创建。"):
            (en?"Copies completed history only. Your draft stays here. No message is sent.":
              "只复制已完成的历史。草稿留在这里，不会发送消息。"),
          onUpdateShow:(v:boolean)=>{if(!v&&!busy.value){forkPrompt.value=null;refocus();}},
          onPositiveClick:()=>{if(forkPrompt.value!==null)void fork(forkPrompt.value);return false;}}),
        question&&h(NModal,{show:true,preset:"dialog",title:en?"Archive this task?":"归档任务？",
          content:question.name,positiveText:en?"Archive":"归档",negativeText:en?"Cancel":"取消",loading:busy.value,
          onUpdateShow:(v:boolean)=>{if(!v&&!busy.value){prompt.value=null;refocus();}},
          onPositiveClick:()=>{if(owner.value?.id===question.id&&!owner.value.has_running)void change(question.id,"archive");return false;}}),
      ]);
    };
  },
});
