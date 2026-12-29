/** 已有本地钩子的配置 DTO。客户端不运行脚本、不读取文件，默认折叠内容。 */
export const hookTypes=[
  {value:"pre_tool_use",label:"工具调用前",note:"准备调用工具时。"},
  {value:"post_tool_use",label:"工具调用后",note:"工具返回结果或失败时。"},
  {value:"user_prompt_submit",label:"用户消息提交时",note:"每轮任务开始时。"},
  {value:"permission_request",label:"权限审批请求时",note:"发生权限确认请求时。"},
];
export type RecordInput={
  event:string;command:string;prompt:string;matcher:string;
  enabled:boolean;hook_type:"prompt"|"command";
};
export type HookRecord=Omit<RecordInput,"hook_type"|"prompt"|"matcher">&{
  id:number;hook_type?:"command"|"prompt";prompt?:string|null;matcher:string|null;
};
export interface HookHost{
  list(signal:AbortSignal):Promise<HookRecord[]>;
  create(body:RecordInput):Promise<HookRecord>;
  update(id:number,body:Partial<RecordInput>):Promise<HookRecord>;
  remove(id:number):Promise<{ok:boolean}>;
}
export function editRecord(item?:HookRecord):RecordInput{
  return {
    event:item?.event??"pre_tool_use",enabled:item?.enabled??true,
    hook_type:item?.hook_type??(item?.command?"command":"prompt"),
    prompt:item?.prompt??"",command:item?.command??"",matcher:item?.matcher??"",
  };
}
export function prepareRecord(form:RecordInput):RecordInput|undefined{
  if(!hookTypes.some(t=>t.value===form.event))return;
  if(form.hook_type!=="prompt"&&form.hook_type!=="command")return;
  const value=form[form.hook_type].trim();
  if(!value)return;
  return {
    event:form.event,hook_type:form.hook_type,enabled:form.enabled,
    // PATCH 对 null / 省略字段都保留原值。显式空串才能清空旧匹配与不再使用的动作。
    matcher:form.matcher.trim(),
    command:form.hook_type==="command"?value:"",
    prompt:form.hook_type==="prompt"?value:"",
  };
}
export function delta(original:RecordInput,change:RecordInput):Partial<RecordInput>{
  const result:Partial<RecordInput>={};
  for(const field of Object.keys(change) as (keyof RecordInput)[]){
    // 不因单纯切换启用状态改动原始内容格式。
    if(change[field]===original[field])continue;
    Object.assign(result,{[field]:change[field]});
  }
  return result;
}
