import {computed,defineComponent,h,ref,watch,type PropType} from "vue";
import {NButton,NModal,NRadio,NRadioGroup} from "naive-ui";
import {ReviewDiff,ReviewFiles,type ReviewRow} from "../plugins/undoReview";
import {rollbackRows} from "../core/rollbackRows";
import type {NativeHost} from "./host";

export const NativeUndo=defineComponent({
  name:"NativeUndo",props:{host:{type:Object as PropType<Pick<NativeHost,"conversation">>,required:true}},
  setup(p){
    const c=p.host.conversation;
    // plan-fix24-10：按轮撤回默认仅撤回消息并保留磁盘文件改动，用户可显式切换为连同文件改动一起撤销。
    const mode=ref<"messages"|"files">("messages");
    watch(()=>c.undo.value?.id,()=>{mode.value="messages";});
    const rows=computed(()=>c.undo.value?.preview.files.map((f,id):ReviewRow=>{
      const at=Math.max(f.path.lastIndexOf("/"),f.path.lastIndexOf("\\"))+1;
      return {id,name:f.path.slice(at),dir:f.path.slice(0,at),action:f.action==="delete"?"delete":"restore",
        reason:f.conflict?f.reason||"无法确认文件状态":undefined,
        read:f.conflict?undefined:()=>rollbackRows(f)};
    })??[]);
    function dismiss(){if(!c.busy.value)c.undo.value=null;}
    return ()=>{
      const preview=c.undo.value?.preview;
      if(!preview)return null;
      const aff=preview.affected as {messages:number;tasks:number;workflows?:number;subagents?:number};
      const parts=[`${aff.messages} 条消息`];
      if(aff.tasks>0)parts.push(`取消 ${aff.tasks} 项任务`);
      if((aff.workflows??0)>0)parts.push(`撤回 ${aff.workflows} 个工作流`);
      if((aff.subagents??0)>0)parts.push(`清理 ${aff.subagents} 个子代理`);
      const hasFiles=rows.value.length>0;
      const kept=rows.value.filter(r=>r.reason!=null).length;
      const rollbackFiles=hasFiles&&mode.value==="files";
      const confirmLabel=rollbackFiles?(kept?"保留冲突文件并撤销":"确认撤回并撤销文件"):"确认仅撤回消息";
      return h(NModal,{show:true,preset:"card",style:{width:"min(640px,94vw)"},class:"native-undo",
        title:"确认撤回本轮及后续内容",maskClosable:false,closeOnEsc:!c.busy.value,closable:!c.busy.value,
        onUpdateShow:(v:boolean)=>{if(!v)dismiss();}},
        {default:()=>[
          h("p",{style:{margin:"0 0 12px",lineHeight:"1.6"}},`将按轮次撤回 ${parts.join("，")}。`),
          hasFiles?h(NRadioGroup,{value:mode.value,onUpdateValue:(v:"messages"|"files")=>{mode.value=v;},
            style:{display:"flex",flexDirection:"column",gap:"8px",marginBottom:"12px"}},
            {default:()=>[
              h(NRadio,{value:"messages"},{default:()=>"仅撤回消息（保留磁盘上的文件改动，同时撤回本轮工作流与子代理）"}),
              h(NRadio,{value:"files"},{default:()=>"撤回消息并撤销文件改动（按下方预览恢复或删除文件）"}),
            ]}):null,
          rollbackFiles&&kept?h("p",{style:{margin:"0 0 8px",color:"var(--text-warning, #b45309)"}},`检测到 ${kept} 个冲突文件，将保留当前版本。`):null,
          hasFiles?h(ReviewFiles,{model:{rows:rows.value,showAction:true,fileIcon:"M5 3h9l5 5v13H5zM14 3v5h5",difference:ReviewDiff}}):null,
        ],footer:()=>h("div",{class:"native-confirm"},[
          h(NButton,{disabled:c.busy.value,onClick:dismiss},{default:()=>"取消"}),
          h(NButton,{type:rollbackFiles?"error":"primary",loading:c.busy.value,onClick:()=>void c.confirmUndo(rollbackFiles)},
            {default:()=>confirmLabel}),
        ])});
    };
  }
});
