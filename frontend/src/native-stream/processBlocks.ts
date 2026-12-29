/** View-only process grouping. Keep the native parser's original tool spans and raw anchors. */
import type {MessageOut} from "@chatcoder/shared";
import type {Group} from "./tools";

type Owner={session_id:number;id:number;identity?:(m:MessageOut)=>string|undefined};
type Thought={kind:"thought";key:string;item:MessageOut};
type ToolRun={kind:"tools";key:string;groups:Group[];flat?:true};
export type ProcessPart=Thought|ToolRun;
type Block=ToolRun|{kind:"mixed";key:string;parts:ProcessPart[]}|{kind:"item";key:string;item:MessageOut};

const isTool=(m:MessageOut)=>m.msg_type==="tool_call"||m.msg_type==="tool_result";
// plan-subagent-flow-1：提供自定义 identity（子代理线程）时交由其判定跨轮与无 turn_id 的归属。
const isOwned=(m:MessageOut,owner?:Owner)=>!!owner&&m.session_id===owner.session_id&&(owner.identity?!!owner.identity(m):m.turn_id===owner.id&&m.thread_id==null);
export const isStandalone=(name:unknown)=>typeof name==="string"&&(
  /^(?:subagent_question|subsession_question)$/.test(name)||
  name==="spawn_subagent"||name==="resume_subagent"||name==="SubAgent"||name==="SubAgentAsync"||
  name==="ResumeSubagent"||name==="present_ui"||name==="PresentUi"||name.endsWith("__present_ui")||
  name==="plan_workflow"||name==="PlanWorkflow"||name==="start_workflow"||name==="StartWorkflow"||
  name==="resume_workflow"||name==="ResumeWorkflow"||name==="suggest_next_task"||name==="SuggestNextTask"||
  name==="request_write_scope"||name==="RequestWriteScope");
const control=(m:MessageOut)=>m.sender_type==="system"||m.sender_type==="user"||!!(
  m.content?.workflow_wakeup||m.content?.goal_continuation||m.content?.subagent_wakeup||m.content?.checkpoint);
export const isProcessThought=(m:MessageOut,owner?:Owner)=>isOwned(m,owner)&&!control(m)&&m.sender_type==="agent"&&(
  m.msg_type==="thinking"||m.msg_type==="text"&&m.content?.thinking===true);
const anchor=(group:Group)=>group.first??group.reply;
const barrier=(group:Group)=>[group.first,group.reply].some(m=>m&&(control(m)||isStandalone(m.content?.tool)));
const groupKey=(group:Group)=>"flow:"+anchor(group)?.id;
const hasOwn=(o:object,k:string)=>Object.hasOwn(o,k);

// plan-20261223-subagent-notice：子代理 / 子会话 / 后台命令通知是老版 mailbox 落库的 system/text 消息。
// 老版在 timeline.turns.ts 里把它们改写成伪工具条目，新版此前只覆盖子代理三类，
// 其余通知落到 NativeMessageEntry 的系统分隔线分支，变成突兀的一行裸协议文本。
// 头部标记与老版 utils/subsessionQuestion.ts 及 bgFormat.ts 同口径。
const NOTICE_HEAD_RE=/^\s*【子代理(提问|进度上报|已完成|失败|已取消)\s*subagent#(\d+)(?:「([\s\S]*?)」)?】\s*/;
const NOTICE_HINT_RE=/^\s*（?答复[：:]/;
const SUBAGENT_NOTICE_TOOLS:Record<string,string>={
  subagent_question:"subagent_question",subagent_report:"subagent_report",subagent_completion:"subagent_completion",
};
const SUBSESS_Q_HEAD_RE=/^\s*(?:\[子会话汇报\]\s*)?(?:「([\s\S]*?)」\s*)?提问\s*（question_id=[^）]*）\s*[：:]/;
const SUBSESS_Q_HINT_RE=/^\s*答复方式\s*[：:]/;
const SUBSESS_N_HEAD_RE=/^\s*(?:\[子会话汇报\]\s*)?(?:「([\s\S]*?)」\s*)?(汇报|结束)\s*[：:]/;
const SUBSESS_RESULT_LEAD_RE=/^\s*turn\s*\d+\s*([^。\n]*)。\s*结论原文\s*[：:]\s*/;
const asFiniteNum=(v:unknown):number|null=>typeof v==="number"&&Number.isFinite(v)?v:null;
function formatBgElapsedInline(totalSec:number):string{
  const sec=Math.max(0,Math.floor(Number.isFinite(totalSec)?totalSec:0));
  if(sec<60)return sec+" 秒";
  const m=Math.floor(sec/60);
  if(sec<3600)return m+" 分 "+String(sec%60).padStart(2,"0")+" 秒";
  return Math.floor(sec/3600)+" 小时 "+String(m%60).padStart(2,"0")+" 分";
}
function mailboxKindOf(c:Record<string,unknown>|undefined):string{
  const mb=c?.mailbox;
  return mb&&typeof mb==="object"&&typeof (mb as Record<string,unknown>).kind==="string"
    ?(mb as Record<string,unknown>).kind as string:"";
}
function parseSubsessionQuestionText(raw:string){
  const text=raw.trim();
  if(!text)return {title:"",body:""};
  let title="",rest=text;
  const head=SUBSESS_Q_HEAD_RE.exec(text);
  if(head){
    title=(head[1]??"").trim();
    rest=text.slice(head[0].length);
  }else{
    const cut=text.indexOf("）："),colon=text.indexOf("：");
    if(cut>=0)rest=text.slice(cut+2);
    else if(colon>=0)rest=text.slice(colon+1);
  }
  const lines=rest.split(/\r?\n/);
  const hint=lines.findIndex(l=>SUBSESS_Q_HINT_RE.test(l));
  if(hint>=0)lines.length=hint;
  const body=lines.join("\n").trim();
  return {title,body:body||text};
}
function parseSubsessionNoticeText(raw:string){
  const text=raw.trim();
  const head=SUBSESS_N_HEAD_RE.exec(text);
  if(!head)return {title:"",kind:"report" as const,status:"",body:text};
  const kind=head[2]==="结束"?"result" as const:"report" as const;
  let body=text.slice(head[0].length).trim(),status="";
  if(kind==="result"){
    const lead=SUBSESS_RESULT_LEAD_RE.exec(body);
    if(lead){status=lead[1].trim();body=body.slice(lead[0].length).trim();}
  }
  return {title:(head[1]??"").trim(),kind,status,body:body||text};
}
// plan-msgfix23：非展示元消息跳过（对齐老版 timeline.turns.ts），不打断相邻工具组。
function isHiddenMessage(m:MessageOut):boolean{
  if(m.msg_type==="artifact"||m.msg_type==="task_card")return true;
  const c=m.content;
  if(m.sender_type==="system"&&c?.divider==="fork")return true;
  if(m.msg_type==="text"&&m.sender_type==="agent"&&!c?.thinking&&!String(c?.text??"").trim()){
    const hasAttach=Array.isArray(c?.attachments)&&c.attachments.length>0;
    const hasRefs=Array.isArray(c?.refs)&&c.refs.length>0;
    const hasFlag=!!(c?.workflow_wakeup||c?.goal_continuation||c?.subagent_wakeup||
      c?.mailbox||c?.question_id||c?.subsession_report);
    if(!hasAttach&&!hasRefs&&!hasFlag)return true;
  }
  return false;
}
function mailboxNoticeGroups(m:MessageOut):Group[]{
  const c=m.content as Record<string,unknown>|undefined;
  if(!c||m.sender_type==="user")return [];
  const kind=mailboxKindOf(c);
  const raw=typeof c.text==="string"?c.text.trim():"";
  const mb=c.mailbox&&typeof c.mailbox==="object"?c.mailbox as Record<string,unknown>:{};
  const sourceId=asFiniteNum(mb.source_session_id)??asFiniteNum(c.subsession_id);
  // 子代理通知优先于子会话分支：三类通知共用 content.subsession_report 回放标记。
  const saTool=Object.hasOwn(SUBAGENT_NOTICE_TOOLS,kind)?SUBAGENT_NOTICE_TOOLS[kind]:"";
  if(saTool&&(saTool==="subagent_question"||m.sender_type==="system")){
    const head=NOTICE_HEAD_RE.exec(raw);
    let agent:number|null=null,title="",status="",body=raw;
    if(head){
      agent=Number(head[2])||null;
      title=(head[3]??"").trim();
      const lines=raw.slice(head[0].length).split(/\r?\n/);
      const hint=lines.findIndex(l=>NOTICE_HINT_RE.test(l));
      if(hint>=0)lines.length=hint;
      // 解析不出正文时返回空串，绝不把内部协议头摆给用户（与老版一致）。
      body=lines.join("\n").trim();
      status=head[1]==="提问"||head[1]==="进度上报"?"":head[1];
    }
    return [{key:"subag-"+m.id,extra:{tool:saTool,args:{agent_id:agent,title,status},
      // 失败按失败态着色；「已取消」是用户主动中止，保持中性完成态。
      ok:status!=="失败",output:body,message_id:m.id,turn_id:m.turn_id??null}}];
  }
  if(kind==="subsession_question"||(typeof c.question_id==="string"&&c.question_id.length>0)){
    const parsed=parseSubsessionQuestionText(raw);
    return [{key:"subq-"+m.id,extra:{tool:"subsession_question",
      args:{source_session_id:sourceId,title:parsed.title,question_id:typeof c.question_id==="string"?c.question_id:""},
      ok:true,output:parsed.body,message_id:m.id,turn_id:m.turn_id??null}}];
  }
  if(m.sender_type==="system"&&(kind==="subsession_report"||kind==="subsession_result"||c.subsession_report===true)){
    const parsed=parseSubsessionNoticeText(raw);
    const isResult=kind==="subsession_result"||parsed.kind==="result";
    return [{key:"subn-"+m.id,extra:{tool:isResult?"subsession_result":"subsession_report",
      args:{source_session_id:sourceId,title:parsed.title,status:parsed.status},
      ok:!(isResult&&/失败|中断/.test(parsed.status)),output:parsed.body,message_id:m.id,turn_id:m.turn_id??null}}];
  }
  if(m.sender_type==="system"&&(kind==="bg_command_done"||kind==="bg_command_stopped")){
    const stopped=kind==="bg_command_stopped";
    const rows=(Array.isArray(c.bg_items)?c.bg_items:[])
      .filter((r):r is Record<string,unknown>=>r!=null&&typeof r==="object");
    if(!rows.length){
      return [{key:"bgnote-"+m.id+"-0",extra:{tool:kind,args:{},ok:true,output:raw,
        message_id:m.id,turn_id:m.turn_id??null}}];
    }
    return rows.map((r,i)=>{
      const rc=asFiniteNum(r.returncode),elapsed=asFiniteNum(r.elapsed);
      const tail=typeof r.tail==="string"?r.tail.trim():"";
      const head=stopped
        ?`用户手动停止${elapsed!=null?` · 已运行 ${formatBgElapsedInline(elapsed)}`:""}`
        :`${rc===0?"退出码 0（成功）":`退出码 ${rc??"未知"}`}${elapsed!=null?` · 耗时 ${formatBgElapsedInline(elapsed)}`:""}`;
      return {key:"bgnote-"+m.id+"-"+i,extra:{tool:kind,
        args:{command:typeof r.command==="string"?r.command:"",shell_id:typeof r.shell_id==="string"?r.shell_id:""},
        ok:stopped?true:rc==null||rc===0,output:tail?`${head}\n\n${tail}`:head,
        duration_ms:elapsed!=null?Math.round(elapsed*1000):null,message_id:m.id,turn_id:m.turn_id??null}};
    });
  }
  return [];
}

export function processBlocks(items:readonly MessageOut[],owner:Owner|undefined,split:(run:readonly MessageOut[])=>Group[],childReader=false,omitViewThoughts?:ReadonlySet<MessageOut>):Block[]{
  const out:Block[]=[];
  let parts:ProcessPart[]=[];
  // 旧版先索引整轮结果，再按调用消息的落库顺序建工具簇。
  // 结果可能被思考、正文或系统唤醒隔开，不能只依赖相邻消息配对。
  // Pair only an unambiguous actual occurrence, never an orphan from a different thread, tool or page.
  const positions=new Map<MessageOut,number>();
  const index=new Map<string,{calls:MessageOut[];replies:MessageOut[];ci:number;ri:number}>();
  for(const [i,m] of items.entries()){
    positions.set(m,i);
    const key=m.content?.call_key;
    if(!isOwned(m,owner)||!isTool(m)||m.sender_type!=="agent"||typeof key!=="string"||!key)continue;
    // plan-tr23-1 旧版部分回执只有调用键，必须先在本轮、同一线程内确认唯一调用，再核对工具名。
    const k=JSON.stringify([m.session_id,m.turn_id,owner?.identity?owner.identity(m):m.thread_id??null,key]);
    const e=index.get(k)??{calls:[],replies:[],ci:0,ri:0};
    if(m.msg_type==="tool_call"){e.calls.push(m);e.ci=i;}else{e.replies.push(m);e.ri=i;}
    index.set(k,e);
  }
  const pair=new Map<MessageOut,MessageOut>(),consumed=new Set<MessageOut>();
  for(const e of index.values())if(e.calls.length===1&&e.replies.length===1&&e.ci<e.ri){
    const call=e.calls[0],reply=e.replies[0];
    const canonical=(name:unknown)=>name==="SubAgentAsync"?"spawn_subagent":name==="ResumeSubagent"?"resume_subagent":
      name==="Read"?"fs_read":name;
    const name=canonical(call.content.tool);
    if(typeof name!=="string"||!name||reply.content.tool!=null&&canonical(reply.content.tool)!==name||
       call.sender_id!=null&&reply.sender_id!=null&&call.sender_id!==reply.sender_id)continue;
    pair.set(call,reply);consumed.add(reply);
  }
  let rawTools:MessageOut[]=[];
  function flush(){
    if(parts.some(p=>p.kind==="tools")&&parts.some(p=>p.kind==="thought")){
      out.push({kind:"mixed",key:parts[0].key,parts});
    }else for(const part of parts){
      out.push(part.kind==="tools"?part:{kind:"item",key:part.key,item:part.item});
    }
    parts=[];
  }
  function flushTools(){
    if(!rawTools.length)return;
    const span=rawTools;
    rawTools=[];
    // plan-flow22-1 一次解析相邻调用和其已核实的回执，保持原始交错顺序。
    // 同一键有多个候选时分开交给解析器，避免把不同工具、分支或孤立回执串在一起。
    const keys=new Set<string>();
    const overlaps=span.some(m=>{
      const key=m.content?.call_key;
      if(typeof key!=="string"||!key)return false;
      if(keys.has(key))return true;
      keys.add(key);
      return false;
    });
    const withReceipt=(m:MessageOut)=>{const r=pair.get(m);return r?[m,r]:[m];};
    const ordered=span.flatMap(withReceipt);
    const groups=overlaps?span.flatMap(m=>split(withReceipt(m))):split(
      ordered.length===span.length?span:ordered.sort((a,b)=>positions.get(a)!-positions.get(b)!));
    const allowed=span.every(item=>isOwned(item,owner));
    // 仅归属异常时逐行展开；运行中的子代理工具调用保持合并，避免完成后折叠闪烁。
    if(childReader&&!allowed){
      flush();for(const g of groups)out.push({kind:"tools",key:groupKey(g),groups:[g],flat:true});
      return;
    }
    if(!allowed||!groups.some(barrier)){
      if(!allowed)flush();
      if(groups.length){
        const prev=allowed?parts.at(-1):undefined;
        if(prev?.kind==="tools")prev.groups.push(...groups);
        else {
          const parsed:ToolRun={kind:"tools",key:groupKey(groups[0]),groups};
          if(allowed)parts.push(parsed);else out.push(parsed);
        }
      }
      return;
    }
    let run:Group[]=[];
    const flushRun=()=>{
      if(!run.length)return;
      const prev=parts.at(-1);
      if(prev?.kind==="tools")prev.groups.push(...run);
      else parts.push({kind:"tools",key:groupKey(run[0]),groups:run});
      run=[];
    };
    for(const group of groups){
      if(barrier(group)){
        flushRun();
        flush();
        out.push({kind:"tools",key:groupKey(group),groups:[group],flat:true});
      }else run.push(group);
    }
    flushRun();
  }
  for(let i=0;i<items.length;){
    const msg=items[i];
    // plan-msgfix23：跳过非展示元消息与空白正文占位，不打断相邻工具组。
    if(isHiddenMessage(msg)){i++;continue;}
    // A validated, original thinking record may be painted between visible text fragments.
    // It remains in the row/store; never introduce a fragment into tool matching or anchors.
    if(omitViewThoughts?.has(msg)&&isProcessThought(msg,owner)){i++;continue;}
    if(isTool(msg)){
      // 已由所属调用补入的结果不单独占行。历史分页中没有调用的孤立结果仍保留。
      if(!consumed.has(msg))rawTools.push(msg);
      i++;
    }else{
      // 旧库里偶尔会留下只有空格的 thinking 占位。它不应制造一行空思考，
      // 也不能切断前后的工具过程。
      if(isProcessThought(msg,owner)&&!String(msg.content?.text??msg.content?.thinking??"").trim()){
        i++;
        continue;
      }
      flushTools();
      const key="flow:"+msg.id;
      // 子代理 / 子会话 / 后台命令通知先于正文判定：它们带 mailbox 标记但 msg_type 是 text，
      // 落到系统分隔线只会是一行裸协议文本。
      // plan-1223-parity-fixes-1：中间汇报、完成通知与后台命令通知按时序排入过程流随轮次折叠；
      // 仅待答复的提问保持独立展示。
      const notices=mailboxNoticeGroups(msg);
      if(notices.length){
        const nTool=notices[0].extra?.tool;
        if(nTool==="subagent_question"||nTool==="subsession_question"){
          flush();out.push({kind:"tools",key:"notice:"+msg.id,groups:notices,flat:true});
        }else{
          const prev=parts.at(-1);
          if(prev?.kind==="tools")prev.groups.push(...notices);
          else parts.push({kind:"tools",key:"notice:"+msg.id,groups:notices});
        }
        i++;continue;
      }
      if(isProcessThought(msg,owner))parts.push({kind:"thought",key,item:msg});
      else {flush();out.push({kind:"item",key,item:msg});}
      i++;
    }
  }
  flushTools();
  flush();
  return out;
}

export function includesToolHit(groups:readonly Group[],hit:number|undefined){
  return hit!==undefined&&groups.some(g=>g.first?.id===hit||g.reply?.id===hit);
}

// A historical call is not running simply because its result isn't loaded. Require a
// unique unfinished key within this row and a matching live record from its active turn.
export function uniquePendingKeys(items:readonly MessageOut[]){
  const counts=new Map<string,{calls:number;replies:number}>();
  for(const m of items){
    const key=m.content?.call_key;
    if(!isTool(m)||typeof key!=="string"||!key)continue;
    const count=counts.get(key)??{calls:0,replies:0};
    if(m.msg_type==="tool_call")count.calls++;
    else count.replies++;
    counts.set(key,count);
  }
  return new Set([...counts].filter(([,n])=>n.calls===1&&n.replies===0).map(([key])=>key));
}

export function currentToolGroups(groups:readonly Group[],pending:ReadonlySet<string>,
  events:Readonly<Record<string,Record<string,unknown>>>|undefined){
  if(!events)return [];
  return groups.flatMap(g=>{
    if(!g.first||g.reply||!pending.has(g.key)||!hasOwn(events,g.key))return [];
    const e=events[g.key], name=g.first.content?.tool;
    if(!e||e.call_key!==g.key||typeof name!=="string"||!name||e.tool!==name||
      e.ok!==undefined||e.returncode!==undefined||e.duration_ms!==undefined)return [];
    return [{key:g.key,extra:e}];
  });
}

const writes=new Set(["editor_apply_diff","multi_file_edit","single_find_and_replace","MultiFileEdit"]);
export function hasLegacyEdit(groups:readonly Group[]){
  return groups.some(g=>[g.first,g.reply].some(m=>{
    const name=m?.content?.tool;
    return typeof name==="string"&&writes.has(name)||!!m?.content?.change_stat;
  }));
}
