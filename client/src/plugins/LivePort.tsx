/** 唯一热订阅、状态行与时长归 Vue；React 保留旧版语义卡、代码容器与吉祥物。 */
import { memo,useContext,useMemo,useSyncExternalStore,type ReactNode } from "react";
import { createPortal } from "react-dom";
import { h } from "vue";
import { NativeArticle,articleViews } from "../../../frontend/src/plugins/nativeArticle";
import { LiveTail,type LiveHost } from "../../../frontend/src/plugins/live";
import { installGroup } from "../../../frontend/src/core/plugins";
import { NaiveHost } from "../components/ui/NaiveHost";
import { LiveStatus } from "../../../frontend/src/plugins/liveStatus";
import { FlowVisibilityContext, subscribeTick } from "../components/chat/useRunningTicker";
import { useUiStore } from "../store/ui";
import { DadaHopMark,StreamingThinkingRow } from "../components/chat/StreamingText";
import { ChatCollapse } from "../components/chat/ChatCollapse";
import { StreamingMarkdown } from "../components/chat/StreamingMarkdown";
import type { StreamingTailProps } from "../components/chat/StreamingTail";
import { visibleStreamingText } from "../components/chat/streamingTailState";
import { rewriteDsmlForStream } from "../components/chat/dsmlStream";
import { browserClock,onIdle } from "../perf/streamClock";
import { recordComponentRender } from "../perf/metrics";
import { scopedLiveFeed } from "../store/liveFeed";
import { transcriptViews } from "./TranscriptPorts";
import { PlainParagraph } from "../../../frontend/src/plugins/transcript";

const parts=installGroup("workbench.stream",{tail:LiveTail,status:LiveStatus});
if(import.meta.hot)import.meta.hot.dispose(parts.dispose);

function channel(){
  let state:{el:HTMLElement;value:string}|null=null;
  const listeners=new Set<()=>void>();
  return {
    read:()=>state,
    subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn);};},
    write(el:HTMLElement|null,value:string){
      if(el===null?!state:state?.el===el&&value===state.value)return;
      state=el?{el,value}:null;
      for(const fn of listeners)fn();
    },
  };
}
type Channel=ReturnType<typeof channel>;
function Target({part,children}:{part:Channel;children(value:string):ReactNode}){
  const saved=useSyncExternalStore(part.subscribe,part.read);
  return saved?createPortal(children(saved.value),saved.el):null;
}

function bind(side:number|null,thread?:number){
  const mind=channel(),rich=channel(),waiting=channel(),processing=channel();
  const host:LiveHost={
    feed:scopedLiveFeed(side,thread),
    clock:browserClock,tick:subscribeTick,
    listen:onIdle,
    reveal:visibleStreamingText,
    format:rewriteDsmlForStream,
    loadPlan:async()=>(await import("./articlePlans")).makeProjector(),
    mounted:{mind:mind.write,rich:rich.write,waiting:waiting.write,processing:processing.write},
    measure:()=>recordComponentRender("streamingTail"),
  };
  return {host,mind,rich,waiting,processing};
}
type Props=StreamingTailProps&{side:number|null};
export const LivePort=memo(function LivePort({side,source,statusLabel,persistedText,workStartMs,thinkingInTimeline}:Props){
  const visible=useContext(FlowVisibilityContext);
  const english=useUiStore(s=>s.language==="en");
  const thread=typeof source==="number"?source:undefined;
  const {host,mind,rich,waiting,processing}=useMemo(()=>bind(side,thread),[side,thread]);
  useSyncExternalStore(parts.subscribe,parts.version);
  useSyncExternalStore(transcriptViews.subscribe,transcriptViews.version);
  useSyncExternalStore(articleViews.subscribe,articleViews.version);
  const article=articleViews.get("article")??NativeArticle;
  const View=parts.get("tail")??LiveTail;
  const indicator=parts.get("status")??LiveStatus;
  const paragraph=transcriptViews.get("paragraph")??PlainParagraph;
  return <>
    <NaiveHost className="turn-group turn-flow streaming-tail" data-live-renderer="vue"
      node={h(View,{host,inline:thinkingInTimeline,persisted:persistedText,paragraph,article,
        indicator,visible,english,statusLabel,workStartMs})}/>
    <Target part={waiting}>{()=><DadaHopMark/>}</Target>
    <Target part={processing}>{()=><DadaHopMark/>}</Target>
    <Target part={mind}>{text=><ChatCollapse open={!!text}><StreamingThinkingRow text={text} threadId={thread}/></ChatCollapse>}</Target>
    <Target part={rich}>{text=><StreamingMarkdown>{text}</StreamingMarkdown>}</Target>
  </>;
});
