// plan-core4-1228：阵容只是本地草稿，使用当前实际可用的模型。仅一款内置模型也能分角色独立回答。
import type {Channel,Person,Roster,TeamRoom} from "./team";
import type {Strategy} from "../../core/collaboration";

export const presets=[
  {id:"preset-review",name:"双视角代码评审",note:"核对逻辑 · 回归测试",strategy:"parallel",roles:[
    ["知微","代码审查","检查实际实现、边界条件与异常路径。按风险排序，给出位置和可复现的依据。","reviewer","0"],
    ["小满","测试验证","独立寻找回归风险、遗漏样例和验证办法，注明哪些已验证，哪些仍需验证。","tester","1"]]},
  {id:"preset-build",name:"架构与实现分工",note:"拆解设计 · 落实方案",strategy:"orchestrated",roles:[
    ["远山","架构设计","负责拆分模块和边界、约定输入输出、识别风险及最小验收集。","architect","2"],
    ["澄明","实现方案","对照现有约束给出可执行变更步骤、兼容要点与验证办法，说明权限限制。","developer","3"]]},
  {id:"preset-debate",name:"方案深度辩论",note:"提出方案 · 反例论证",strategy:"discuss",roles:[
    ["青禾","方案主张","提出可以落实的方案和证据，并在讨论后归纳共识和未解决分歧。","planner","5"],
    ["见山","反例核查","寻找能推翻当前方案的反例，用相同指标对照备选方案和代价。","reviewer","4"]]},
  {id:"preset-duo",name:"自由双人搭档",note:"独立思考 · 相互补充",strategy:"auto",roles:[
    ["言一","主责搭档","明确用户目标，给出直接可用的结论，并说明依据。","planner","1"],
    ["言二","协作搭档","从另一种角度独立分析，补充遗漏、限制和下一步。","reviewer","0"]]},
] as const;
export const shortModes=[["auto","自动"],["discuss","讨论"],["parallel","并行"],["orchestrated","主导"],["relay","接力"]] as const;
export const examples=[
  ["代码审查","请分别从业务逻辑和回归风险两个角度审查这组改动，标出问题位置并给出验证步骤。"],
  ["方案设计","请设计一套可分阶段交付的方案，说明架构边界、关键取舍与各阶段验收条件。"],
  ["联合排查","请独立排查这个问题，先列出复现步骤与证据，再讨论最可能的原因和修复办法。"],
  ["文档对照","请对照需求文档和现有实现，列出已实现的条目、差异以及仍需确认的问题。"],
] as const;
export function suggestedRoomTitle(prompt:string){
  const sentence=prompt.trim().split(/\r?\n|[。！？!?；;]/u).map(s=>s.replace(/^\s*[>*#-]+\s*/,"").trim()).find(Boolean)??"";
  const clean=sentence.replace(/\s+/gu," ");
  return Array.from(clean).slice(0,28).join("")||"新协作";
}
export function makePreset(id:string,sources:Channel[],unique:()=>string):Roster|undefined{
  const preset=presets.find(p=>p.id===id);
  if(!preset)return;
  const usable=sources.filter(s=>s.agent==="chatcoder"||s.installed&&(s.agent!=="codex"||!!s.account_id));
  const choices=usable.flatMap(s=>s.models.filter(m=>m.id).map(m=>({s,m})));
  const local=choices.filter(c=>c.s.agent==="chatcoder");
  const pool=local.length?local:choices;
  if(!pool.length)return;
  const members=preset.roles.map(([display_name,role_name,instructions,role,avatar],index):Person=>{
    const {s,m}=pool[index%pool.length];
    return {ref:unique(),agent:s.agent,model:m.id,name:m.name,variant:m.id,account_id:s.account_id,
      effort:m.default||m.efforts?.[0]||"",access:"readonly",avatar,display_name,role_name,instructions,roles:[role]};
  });
  return {members,lead_ref:members[0].ref};
}
export type LaunchResources={attachments:{file_id:string;filename:string}[];project_paths:string[];session_refs:{kind:"chat"|"collaboration";id:number;title:string}[]};
export const emptyResources=():LaunchResources=>({attachments:[],project_paths:[],session_refs:[]});
export function firstDispatch(room:TeamRoom,participants:Person[],prompt:string,strategy:Strategy,resources:LaunchResources){
  if(room.roster_rev!==1||!room.generation||room.archived||!room.members.length)throw Error("新房间的阵容已变化，请进入房间核对。");
  const selected=participants.map(p=>{
    const matches=room.members.filter(m=>m.display_name===p.display_name&&m.agent===p.agent&&m.model===p.model);
    const m=matches[0];
    if(matches.length!==1||!m.member_id||!m.binding_revision||m.access!==p.access||p.agent==="codex"&&m.account_id!==p.account_id)
      throw Error("成员绑定已变更，请进入房间重新确认。");
    return m;
  });
  const ids=selected.map(m=>m.member_id);
  if(!ids.length||new Set(ids).size!==ids.length)throw Error("未核实首轮接收人，请检查成员。");
  const attached=resources.attachments.length||resources.project_paths.length||resources.session_refs.length;
  return {contract_version:2,roster_rev:room.roster_rev,generation:room.generation,strategy,target_member_ids:ids,
    bindings:selected.map(({member_id,binding_revision})=>({member_id,binding_revision})),
    prompt:prompt.trim()||"请查阅所附资料并给出建议。",read_member_ids:[],attachments:resources.attachments,
    project_paths:resources.project_paths,session_refs:resources.session_refs.map(({kind,id})=>({kind,id})),
    extensions:[],resource_member_ids:attached?ids:[]};
}
