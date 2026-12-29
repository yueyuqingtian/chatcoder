/** 纯 Vue 的协议回放宿主；仅由独立测试构建显式指定为入口。 */
import { createApp, defineComponent, h, shallowReactive } from "vue";
import "../src/native/styles";
import { WorkbenchTheme } from "../src/theme";
import { NativeTranscript, createStreamReducer, type NativeStreamEvent, type NativeTranscriptModel } from "../src/native-stream";

const actions: {action:string; payload:unknown}[] = [];
const transfers:NativeStreamEvent[]=[];
let refreshes=0, earlier=0, writes=0;
const model = shallowReactive<NativeTranscriptModel>({
  sessionId:30, messages:[], turns:[], live:"", thinking:"", running:false, loading:false, more:false,
  onEarlier() { earlier++; },
  onAction(action,payload) {
    actions.push({action,payload});
    return new Promise<void>(done => setTimeout(done, 100));
  },
});
const reducer = createStreamReducer({
  read:()=>model,write:patch=>{writes++;Object.assign(model,patch);},
  refresh:()=>{refreshes++;},thread:e=>{transfers.push(e);},
});
Object.assign(window,{play:{
  patch(value:Partial<NativeTranscriptModel>) { Object.assign(model,value); },
  deliver(event:NativeStreamEvent){reducer.receive(event);},
  flush:reducer.flush,
  totals(){return {writes,earlier,refreshes,actions,threads:transfers.length};},
}});
const Root = defineComponent({
  setup:()=>()=>h(WorkbenchTheme,null,{default:()=>h("main",{class:"chat-panel",style:{
    height:"100dvh", width:"100%", display:"flex", flexDirection:"column", minWidth:0,
  }},[h(NativeTranscript,{model}),h("textarea",{class:"composer-input",style:{height:"76px",width:"95%"}})])}),
});
createApp(Root).mount("#fixture");
