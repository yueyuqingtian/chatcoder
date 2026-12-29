// plan-core4-1228：独立测试入口复用正式组件与全部主题样式，浏览器测试替换网络，不接日用数据。
import {createApp,h,shallowReactive} from "vue";
import "../src/native/styles";
import "../src/native-inspector/inspector.css";
import "../src/native-inspector/agents.css";
import "../src/panels/workflowControls.css";
import {WorkbenchTheme} from "../src/theme";
import NativeUsageRing from "../src/features/session/NativeUsageRing.vue";
import NativeCompactCard from "../src/native-stream/NativeCompactCard.vue";
import NativeLiveTail from "../src/native-stream/NativeLiveTail.vue";
import "../src/native-stream/transcript.css";
import GitInspector from "../src/features/inspector/GitInspector.vue";
import WorkflowFileReview from "../src/features/inspector/WorkflowFileReview.vue";
import WorkflowDetail from "../src/features/inspector/WorkflowDetail.vue";
import WorkflowActions from "../src/features/inspector/WorkflowActions.vue";
import FilesResource from "../src/features/inspector/FilesResource.vue";
import SummaryPanel from "../src/features/inspector/SummaryPanel.vue";
import {teamScreens} from "./core4-team.js";
const params=new URLSearchParams(location.search);
const mode=params.get("view");
document.documentElement.dataset.theme=params.get("theme")||"light";
const scope=shallowReactive({projectId:1,sessionId:1,language:"zh",route:"chat",notify(){},
  sessions:[{id:1,title:"上次开发"},{id:2,title:"本次审阅"}]});
const tool=()=>({scope,owner:{sessionId:scope.sessionId,projectId:scope.projectId},kind:mode,visible:true,launch(){}});
const files=["src/bridge.ts","测试资料/说明和图例.md","web/pages/Settings.vue","docs/发布说明.md","src/target.rs","api/routes.py","src/app.ts"];
const view=shallowReactive({files,local:false,hide(){view.active=undefined;},toggle(path){
  view.active={path,data:{diff:"@@ -12 +12 @@\n-const retry = 1;\n+const retry = 3;\n"}};}});
const node={node_id:1,program_id:1,program_title:"功能验证",flow_key:"a",flow_title:"核对工作区",node_title:"审阅差异",
  summary:"修改需要回归验证提交历史与贮藏文件的行内展示。",rework_round:0,attempt_no:2,detail:{
    plan:["确认提交与选择的文件一致","切换到上一行验证展开状态"],verification:["检查历史","确认没有旧内容残留"],
    issues:[{severity:"major",problem:"窄栏内的长路径需要适当折行",file:files[1]}]}};
const actions={small:true,busy:false,items:[{key:"start",label:"继续",variant:"primary",onClick(){}},
  {key:"drop",label:"放弃",variant:"danger-ghost",onClick(){window.dropSelected=true;}}]};
const model={sessionId:1,messages:[],turns:[],live:"",thinking:"",running:false,loading:false,onAction(){}};
const msg={id:115,session_id:1,turn_id:7,sender_type:"system",msg_type:"summary",
  content:{checkpoint:true,compaction_id:"sample",trigger:"manual",index:3,shadowed_ids:Array.from({length:21},(_,i)=>i+1),post_compact_tokens:78500,
    saved_tokens:821200,shadowed_tokens:884500,text:"<compacted-summary>## 当前进度\n已核对模型的上下文用量，按文件和工具查找原始记录。</compacted-summary>"}};
const screens={
  ...teamScreens,
  compact:()=>h("div",{class:"ntr chat-panel",style:{padding:"12px",display:"block",overflow:"auto"}},[
    h(NativeCompactCard,{msg,model}),
    h("footer",{style:{display:"flex",justifyContent:"flex-end",padding:"12px"}},[
      h(NativeUsageRing,{sessionId:1,scope,turnId:null,modelId:1,running:false,en:false})])]),
  error:()=>h("div",{class:"ntr chat-panel",style:{padding:"12px"}},[h(NativeLiveTail,{model:{...model,running:true,
    runId:7,compactFailure:"摘要服务暂时不可用，本轮会继续保留已有的历史。"}})]),
  git:()=>h(GitInspector,tool()),
  csv:()=>h(FilesResource,{project:1,path:"examples/table.csv",locate(){}}),
  workflow:()=>h("div",{class:"wf-control-host",style:{padding:"12px",overflow:"auto"}},[h(WorkflowFileReview,{view}),h(WorkflowActions,{view:actions})]),
  detail:()=>h("section",{class:"ni-agent-detail"},[h("div",{class:"wb-agent-top",style:{height:"90px"}},[h(WorkflowDetail,{node,visible:true,history:async()=>[]})])]),
  summary:()=>h(SummaryPanel,tool()),
};
window.switchSession=id=>{scope.sessionId=id;};
createApp({render:()=>h(WorkbenchTheme,null,{default:()=>h("main",{id:"panel",class:mode in teamScreens?"co-workspace":"app-pane-right right-panel wb-git-host"},[screens[mode]()])})}).mount("#fixture");
