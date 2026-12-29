/** 仅在离线 QA 包中运行，三路合成数据。旁路与线程无 API 或 WS。 */
import { useEffect,useState } from "react";
import { StreamingTail } from "../components/chat/StreamingTail";
import { ConvoScopeProvider } from "../components/chat/convoScope";
import { useSideChatStore,type SideConvo } from "../store/sideChat";
import { useChatStore } from "../store/chat";
import { FlowVisibilityContext } from "../components/chat/useRunningTicker";
import { setWindowMotion } from "./bus";

type Case={
  started?:number;hidden?:boolean;
  body?:string;thinking?:string;thread?:number;persisted?:string;status?:string;
  mindInTimeline?:boolean;active?:boolean;side?:string;child?:string;moving?:boolean;
};
export function LiveFixture(){
  const [options,setOptions]=useState<Case>({});
  useEffect(()=>{
    const apply=(spec:Case)=>{
      const {body="",thinking="",child="",side="",moving=false}=spec;
      setWindowMotion(moving);
      useChatStore.setState({
        streamingBuffers:{2:body},thinkingBuffers:{2:thinking},
        subagentStreams:{17:child,18:"另一路线程"},subagentThinking:{},
      });
      const draft:SideConvo={
        sessionId:909,loaded:true,messages:[],turns:[],
        streamingBuffers:{7:side},thinkingBuffers:{},runningTurnId:1003,
        isRunning:true,turnStatus:null,contextDraft:"",approvalQueue:[],pendingApproval:null,error:null,
      };
      useSideChatStore.setState({convos:{909:draft}});
      setOptions(spec);
    };
    const api=window as unknown as {issueFrame?:(spec:Case)=>void};
    apply({});
    api.issueFrame=apply;
    return ()=>{delete api.issueFrame;setWindowMotion(false);};
  },[]);
  const active=options.active!==false;
  return <FlowVisibilityContext.Provider value={!options.hidden}><div data-test="three-stream-probe" style={{maxWidth:700}}>
    <article data-bucket="main">
      <StreamingTail active={active} workStartMs={options.started} statusLabel={options.status} persistedText={options.persisted}
        thinkingInTimeline={options.mindInTimeline}/>
    </article>
    <article data-bucket="thread">
      <StreamingTail active={active} source={options.thread??17}/>
    </article>
    <article data-bucket="side">
      <ConvoScopeProvider sessionId={909}><StreamingTail active={active}/></ConvoScopeProvider>
    </article>
  </div></FlowVisibilityContext.Provider>;
}
