/** Read-only presentation of new, exactly paired ordinary Agent archives. */
import type {MessageOut,TurnOut} from "@chatcoder/shared";

export type HistoryFragment=Readonly<{channel:"text"|"thinking";key:string;value:string;anchor?:number}>;
type OrderedHistory=Readonly<{text:MessageOut;thought:MessageOut;leading?:HistoryFragment;
  tail:readonly HistoryFragment[];wholeText:boolean}>;
const pos=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const hi=(n:number)=>n>=0xd800&&n<=0xdbff;
const low=(n:number)=>n>=0xdc00&&n<=0xdfff;
function validUnicode(s:string){
  for(let i=0;i<s.length;i++){
    const x=s.charCodeAt(i);
    if(hi(x)){if(!low(s.charCodeAt(++i)))return false;}
    else if(low(x))return false;
  }
  return true;
}
const atBoundary=(s:string,end:number)=>!low(s.charCodeAt(end));

type HistoryViews=Readonly<{texts:ReadonlyMap<MessageOut,OrderedHistory>;
  leading:ReadonlyMap<MessageOut,HistoryFragment>;omitted:ReadonlySet<MessageOut>}>;
const control=(c:Record<string,unknown>)=>!!(c.fork_history||c.inherited||c.workflow_wakeup||
  c.goal_continuation||c.subagent_wakeup||c.is_subagent);
const maxPairs=25; // up to 24 intermediate tool rounds plus the final tail

function orderedPair(thought:MessageOut,text:MessageOut,requiresWholeText:(text:string)=>boolean):OrderedHistory|undefined{
  if(thought.msg_type!=="thinking"||text.msg_type!=="text"||thought.id+1!==text.id||
     !pos(text.sender_id)||thought.sender_id!==text.sender_id||thought.sender_type!=="agent"||text.sender_type!=="agent")return;
  // Exactly the two canonical records produced by the ordinary terminal SaveOwner.
  if(Object.keys(thought.content).length!==1||Object.keys(text.content).length!==2||
     !Object.hasOwn(thought.content,"text")||!Object.hasOwn(text.content,"text")||!Object.hasOwn(text.content,"view_order"))return;
  const mark=text.content.view_order;
  if(!record(mark)||Object.keys(mark).length!==3||mark.v!==1||!pos(mark.thinking_message_id)||
     mark.thinking_message_id!==thought.id||!Array.isArray(mark.runs)||mark.runs.length<2||mark.runs.length>256)return;
  const publicText=text.content.text,reasoning=thought.content.text;
  if(typeof publicText!=="string"||typeof reasoning!=="string"||!publicText.trim()||!reasoning.trim()||
     publicText.length+reasoning.length>240_000||!validUnicode(publicText)||!validUnicode(reasoning))return;
  const source={text:publicText,thinking:reasoning},done={text:0,thinking:0};
  const anchors={text:text.id,thinking:thought.id};
  const fragments:HistoryFragment[]=[];let before:HistoryFragment["channel"]|undefined,textParts=0;
  for(const [n,run] of mark.runs.entries()){
    if(!Array.isArray(run)||run.length!==2)return;
    const channel:unknown=run[0],end:unknown=run[1];
    if((channel!=="text"&&channel!=="thinking")||before===channel||!pos(end))return;
    const started=done[channel],body=source[channel];
    if(end<=started||end>body.length||!atBoundary(body,end))return;
    fragments.push({channel,key:"view-order:"+text.id+":"+n,value:body.slice(started,end),anchor:started===0?anchors[channel]:undefined});
    done[channel]=end;before=channel;
    if(channel==="text")textParts++;
  }
  if(done.text!==publicText.length||done.thinking!==reasoning.length)return;
  // Multiple visible runs must not reinterpret half of a code fence, formula, or a URL.
  if(textParts>1&&requiresWholeText(publicText))return;
  // The compatibility painter already renders this order without any synthetic view objects.
  if(fragments.length===2&&fragments[0].channel==="thinking")return;
  const leading=fragments[0].channel==="thinking"?fragments[0]:undefined;
  return {text,thought,leading,tail:leading?fragments.slice(1):fragments,wholeText:textParts===1};
}

export function orderedHistoryView(items:readonly MessageOut[],turn:TurnOut|undefined,
  session:number|null,requiresWholeText:(text:string)=>boolean):HistoryViews|undefined{
  if(!turn||!pos(session)||turn.session_id!==session||!pos(turn.id)||!pos(turn.user_message_id)||
     turn.inherited!==false||turn.status!=="completed"||turn.plan_status||turn.plan_doc_path)return;
  const began=turn.started_at&&Date.parse(turn.started_at),ended=turn.completed_at&&Date.parse(turn.completed_at);
  if(typeof began!=="number"||typeof ended!=="number"||!Number.isFinite(began)||!Number.isFinite(ended)||ended<began)return;
  if(!items.some(m=>m.content&&Object.hasOwn(m.content,"view_order")))return;
  const user=items[0],tail=items.at(-1);
  if(!user||!tail||user.id!==turn.user_message_id||user.sender_type!=="user"||user.msg_type!=="text")return;
  // A genuine optional compact checkpoint is saved after, not part of, the canonical step/tail.
  const checkpoint=tail.msg_type==="summary"&&tail.sender_type==="system"&&tail.content?.checkpoint===true?tail:undefined;
  const last=checkpoint?items.at(-2):tail;
  if(!last||last.sender_type!=="agent"||!pos(last.sender_id)||
     !["text","thinking","tool_result"].includes(last.msg_type))return;
  let prev=0,hints=0;
  const claims=new Map<number,number>();
  for(const m of items){
    if(!pos(m.id)||m.id<=prev||m.session_id!==session||m.turn_id!==turn.id||m.thread_id!==null||!record(m.content)||
       control(m.content)||(m!==checkpoint&&m.content.checkpoint)||
       (m!==user&&m!==checkpoint&&(m.sender_type!=="agent"||m.sender_id!==last.sender_id)))return;
    if(Object.hasOwn(m.content,"view_order")){
      if(++hints>maxPairs)return;
      const mark=m.content.view_order,target=record(mark)?mark.thinking_message_id:undefined;
      if(pos(target))claims.set(target,(claims.get(target)??0)+1);
    }
    prev=m.id;
  }
  const texts=new Map<MessageOut,OrderedHistory>(),leading=new Map<MessageOut,HistoryFragment>(),omitted=new Set<MessageOut>();
  for(let i=2;i<items.length;i++){
    const text=items[i],thought=items[i-1];
    if(claims.get(thought.id)!==1||!Object.hasOwn(text.content,"view_order"))continue;
    const result=orderedPair(thought,text,requiresWholeText);
    if(!result)continue;
    texts.set(text,result);
    if(result.leading)leading.set(thought,result.leading);
    else omitted.add(thought);
  }
  if(texts.size)return {texts,leading,omitted};
}
