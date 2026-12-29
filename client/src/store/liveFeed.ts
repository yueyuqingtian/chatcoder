/** 流式订阅显式绑定主会话 / 独立侧会话 / 子代理单桶，避免隐式跨窗读主缓冲。 */
import { useChatStore } from "./chat";
import { useSideChatStore } from "./sideChat";
import { mergedLiveFeed } from "./streamMerged";
import type { LiveFeed } from "../../../frontend/src/core/live";

function singleBucket(){
  let last:Record<number,string>|undefined;
  let merged="";
  return (source?:Record<number,string>)=>{
    if(source!==last){
      last=source;
      merged=source?Object.values(source).join(""):"";
    }
    return merged;
  };
}

export function scopedLiveFeed(side:number|null,thread?:number):LiveFeed{
  if(thread!=null)return {
    read(){
      const s=useChatStore.getState();
      return {text:s.subagentStreams[thread]??"",thinking:s.subagentThinking[thread]??""};
    },
    subscribe(fn){
      return useChatStore.subscribe((s,p)=>{
        if(s.subagentStreams[thread]!==p.subagentStreams[thread]||
          s.subagentThinking[thread]!==p.subagentThinking[thread])fn();
      });
    },
  };
  if(side==null)return mergedLiveFeed;
  const body=singleBucket(),mind=singleBucket();
  return {
    read(){
      const c=useSideChatStore.getState().convos[side];
      return {text:body(c?.streamingBuffers),thinking:mind(c?.thinkingBuffers)};
    },
    subscribe(fn){
      return useSideChatStore.subscribe((s,p)=>{
        const a=s.convos[side],b=p.convos[side];
        if(a?.streamingBuffers!==b?.streamingBuffers||a?.thinkingBuffers!==b?.thinkingBuffers)fn();
      });
    },
  };
}
