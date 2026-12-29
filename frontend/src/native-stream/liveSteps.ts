import type {MessageOut} from "@chatcoder/shared";
import {processBlocks} from "./processBlocks";
import type {Group} from "./tools";
import type {NativeTranscriptModel} from "./types";
import {split} from "./tools";

export type LiveStep={key:string;ordered?:boolean;thinking:string;text:string;groups:Group[];user?:MessageOut};
/** Tool/interaction cards must not claim later thought or swallow its place in the timeline. */
const boundary=(value:unknown,min:number,max:number)=>
  typeof value==="number"&&Number.isSafeInteger(value)&&value>=min&&value<=max?value:min;

type Anchor =
  | { kind: "tool"; group: Group; t: number; b: number; seq: number }
  | { kind: "user"; msg: MessageOut; t: number; b: number; seq: number; toolArrival?:number };

/** plan-r0108-3：提取当前运行轮次中除首条提问外由用户轮中注入的补充消息及其流式位置锚点。 */
function injectedUsers(model: NativeTranscriptModel) {
  if (model.embedded || !model.running || !model.sessionId || !model.runId) return [];
  const turn = model.turns.find(t => t.id === model.runId && t.session_id === model.sessionId);
  const candidates = model.messages.filter(
    m => m.session_id === model.sessionId && m.turn_id === model.runId && m.thread_id == null &&
      m.sender_type === "user" && m.msg_type === "text",
  );
  if (!candidates.length) return [];
  const initialId = turn?.user_message_id ?? candidates[0].id;
  const extras = candidates.filter(m => m.id !== initialId);
  if (!extras.length) return [];
  const marks = new Map((model.liveMarks ?? []).map(mk => [mk.id, mk]));
  return extras.map(msg => {
    const mk = marks.get(msg.id);
    return {
      msg,
      seq:mk?.originalId??msg.id,
      toolArrival:mk?.toolArrival,
      t: mk ? boundary(mk.thinkingEnd, 0, model.thinking.length) : model.thinking.length,
      b: mk ? boundary(mk.textEnd, 0, model.live.length) : model.live.length,
    };
  });
}

function mergedAnchors(model: NativeTranscriptModel, groups: Group[]): Anchor[] {
  const out: Anchor[] = [];
  let seq = 0;
  let lastT = 0, lastB = 0;
  for (const g of groups) {
    const t = boundary(g.extra?.thinking_end, lastT, model.thinking.length);
    const b = boundary(g.extra?.text_end, lastB, model.live.length);
    lastT = t; lastB = b;
    out.push({ kind: "tool", group: g, t, b, seq: seq++ });
  }
  for (const u of injectedUsers(model)) {
    out.push({ kind: "user", ...u });
  }
  // plan-flow-1229 连续工具之间可能没有任何增量，用发送时已收到的调用区分前后。
  const rank=(a:Anchor)=>a.kind==="tool"?Number(a.group.extra?._arrival??0):a.toolArrival??Infinity;
  out.sort((x, y) => {
    if (x.t !== y.t) return x.t - y.t;
    if (x.b !== y.b) return x.b - y.b;
    const diff=rank(x)-rank(y);
    if(diff)return diff;
    if (x.kind !== y.kind) return x.kind === "tool" ? -1 : 1;
    return x.seq - y.seq;
  });
  return out;
}

// plan-mid1-1 只在工具与轮中用户消息边界切开同一轮缓冲。相邻调用保持成组，完整快照和断线恢复沿用原始文本。
function traced(model:NativeTranscriptModel,anchors:readonly Anchor[]):LiveStep[]|undefined{
  const t=model.flowOrder;
  if(!t||t.session!==model.sessionId||t.turn!==model.runId||t.live!==model.live.length||
    t.thinking!==model.thinking.length||!t.live||!t.thinking)return;
  const out:LiveStep[]=[];
  let ti=0,bi=0,i=0;
  function cut(toT:number,toB:number){
    while(ti<toT||bi<toB){
      const r=t!.runs[i];if(!r)return false;
      const think=r.channel==="thinking",at=think?ti:bi,end=Math.min(r.end,think?toT:toB);
      if(end<=at)return false; // Missing/inconsistent replay boundary: do not invent a chronology.
      const chunk=(think?model.thinking:model.live).slice(at,end);
      // plan-flow22-1 一个步骤可容纳先思考后回答。反向交错和工具之间的边界必须保留。
      const previous=out.at(-1);
      if(!think&&previous&&!previous.user&&previous.thinking&&!previous.text&&!previous.groups.length){
        previous.text=chunk;
        previous.ordered=true;
      }else out.push({key:"ordered:"+i+":"+at,thinking:think?chunk:"",text:think?"":chunk,groups:[]});
      if(think)ti=end;else bi=end;
      if(end===r.end)i++;
    }
    return true;
  }
  for(const item of anchors){
    const a=boundary(item.t,ti,t.thinking),b=boundary(item.b,bi,t.live);
    if(!cut(a,b))return;
    if(item.kind==="user"){
      out.push({key:"user:"+item.msg.id,thinking:"",text:"",groups:[],user:item.msg});
    }else{
      if(!out.length||out[out.length-1].user)out.push({key:"step:"+item.group.key,thinking:"",text:"",groups:[]});
      out[out.length-1].groups.push(item.group);
    }
  }
  const prefix=out.length;
  if(!cut(t.thinking,t.live))return;
  if(out.length>prefix&&!out[out.length-1].user)out[out.length-1].key="tail";
  else out.push({key:"tail",thinking:"",text:"",groups:[]});
  return out;
}
export function liveSteps(model:NativeTranscriptModel):LiveStep[]{
  const groups=split([],model);
  const anchors=mergedAnchors(model,groups);
  const observed=traced(model,anchors);
  if(observed)return observed;
  const result:LiveStep[]=[];
  let ti=0,bi=0;
  for(const item of anchors){
    const t=boundary(item.t,ti,model.thinking.length);
    const b=boundary(item.b,bi,model.live.length);
    if(item.kind==="user"){
      if(t>ti||b>bi){
        result.push({key:"preuser:"+item.msg.id,thinking:model.thinking.slice(ti,t),text:model.live.slice(bi,b),groups:[]});
      }
      result.push({key:"user:"+item.msg.id,thinking:"",text:"",groups:[],user:item.msg});
    }else{
      if(!result.length||result[result.length-1].user||t>ti||b>bi){
        result.push({key:"step:"+item.group.key,thinking:model.thinking.slice(ti,t),text:model.live.slice(bi,b),groups:[]});
      }
      result[result.length-1].groups.push(item.group);
    }
    ti=t;bi=b;
  }
  result.push({key:"tail",thinking:model.thinking.slice(ti),text:model.live.slice(bi),groups:[]});
  return result;
}

// plan-fix21-1 实时片段沿用落库的分组边界。临时条目仅供渲染，不能当成已落库消息执行操作。
export function liveBlocks(steps:readonly LiveStep[],model:NativeTranscriptModel){
  const owner={session_id:model.sessionId??0,id:model.runId??0};
  const items:MessageOut[]=[];
  const byKey=new Map<string,Group>();
  function append(msg_type:string,content:Record<string,unknown>){
    items.push({id:-items.length-1,turn_id:owner.id,session_id:owner.session_id,
      sender_type:"agent",msg_type,content} as MessageOut);
  }
  for(const step of steps){
    if(step.key==="tail")break;
    if(step.user){
      items.push(step.user);
      continue;
    }
    if(step.thinking.trim())append("thinking",{text:step.thinking});
    if(step.text.trim())append("text",{text:step.text});
    for(const g of step.groups){
      const x=g.extra??{};
      byKey.set(g.key,g);
      append("tool_call",{...x,call_key:g.key});
      if(typeof x.ok==="boolean")append("tool_result",{...x,call_key:g.key,output:x.output_preview});
    }
  }
  return processBlocks(items,owner,span=>split(span,model).map(g=>({...g,extra:byKey.get(g.key)?.extra})));
}
