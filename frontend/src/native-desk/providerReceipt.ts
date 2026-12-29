/** 只有写回执与独立回读的登记身份同时匹配，才可认定完成。
 * 若写回执缺失，不可凭一个同名条目猜测写入来源。这里不接收凭据内容。 */
export type Registration={
  name:string;api_format:string;base_url:string;is_active?:boolean;proxy_mode?:string;proxy_url?:string;requiresStoredKey?:boolean;
};
type ProviderView={
  id:number;name:string;api_format:string;base_url:string|null;proxy_mode?:string;proxy_url?:string|null;
  is_active:boolean;has_api_key:boolean;credential_count?:number;active_credential_count?:number;
};
export type RegistrationAttempt={
  intent:Registration;existingId?:number;previousIds:ReadonlySet<number>;id?:number;checked?:boolean;
};
const clean=(v:unknown)=>typeof v==="string"?v.trim():"";
const mode=(v:unknown)=>v==="global"?"inherit":v;
function base(v:unknown,format:string){
  const text=clean(v);
  // Python 的 TA3 登记语义会规范化尾斜杠；其他 URI 保持原样。
  return format==="ta3"?text.replace(/\/+$/,""):text;
}
function row(v:unknown):v is ProviderView{
  if(!v||typeof v!=="object")return false;
  const p=v as Partial<ProviderView>;
  return typeof p.id==="number"&&Number.isSafeInteger(p.id)&&p.id>0&&typeof p.name==="string"&&
    typeof p.api_format==="string"&&(p.base_url===null||typeof p.base_url==="string")&&
    typeof p.is_active==="boolean"&&typeof p.has_api_key==="boolean"&&
    (p.credential_count===undefined||typeof p.credential_count==="number"&&Number.isSafeInteger(p.credential_count)&&p.credential_count>=0)&&
    (p.active_credential_count===undefined||typeof p.active_credential_count==="number"&&Number.isSafeInteger(p.active_credential_count)&&p.active_credential_count>=0);
}
function same(p:ProviderView,data:Registration){
  return (data.is_active==null||p.is_active===data.is_active)&&p.name===data.name&&p.api_format===data.api_format&&base(p.base_url,p.api_format)===base(data.base_url,p.api_format)&&
    (data.proxy_mode==null||mode(data.proxy_mode)===mode(p.proxy_mode))&&
    (data.proxy_url==null||clean(data.proxy_url)===clean(p.proxy_url))&&
    (!data.requiresStoredKey||p.has_api_key&&(p.credential_count===undefined||p.credential_count===1)&&
      (p.active_credential_count===undefined||p.active_credential_count===1));
}
export function ackId(value:unknown,a:RegistrationAttempt){
  if(!row(value)||!same(value,a.intent))return;
  if(a.existingId!=null?value.id!==a.existingId:a.previousIds.has(value.id))return;
  return value.id;
}
export function receiptState(value:unknown,a:RegistrationAttempt):"invalid"|"confirmed"|"found"|"missing"{
  if(!Array.isArray(value)||!value.every(row)||new Set(value.map(p=>p.id)).size!==value.length)return "invalid";
  if(a.id!=null&&value.some(p=>p.id===a.id&&same(p,a.intent)))return "confirmed";
  return value.some(p=>same(p,a.intent)&&(a.existingId==null||a.existingId===p.id))?"found":"missing";
}

export type SaveErrorClassification=
  |{kind:"rejected";message:string}
  |{kind:"unconfirmed";message:string};

/** 仅白名单已知服务端固定中文提示，避免任何上游正文或密钥进入界面。 */
const SAFE_REJECT_MESSAGES:Record<string,string>={
  "无法访问本机凭据，请在保存它的 Windows 用户下重试":"本机凭据保护存储不可用，未保存，请检查当前 Windows 用户环境。",
  "该供应商依赖账号或私密配置，请在原后端管理":"该供应商依赖账号或私密配置，无法按此方式保存，未提交。",
  "无法分配凭据标识":"无法分配凭据标识，未保存，请稍后重试。",
  "未能核对供应商和凭据，登记未提交":"未能核对供应商和凭据，登记未提交，未留下半登记。",
};

/** 区分明确拒绝（未提交）与交付未知（可能已提交、禁止自动重提）。 */
export function classifyProviderSaveError(http:{status:number;message?:string}|undefined,hasInitialKey:boolean):SaveErrorClassification{
  if(!http||!Number.isInteger(http.status)){
    return {kind:"unconfirmed",message:"供应商保存未确认（连接中断或超时）。请先核对供应商列表，不要重复提交。"};
  }
  const {status,message}=http;
  // 408/502/504 属于传输/超时歧义状态，服务端是否提交无法确认。
  if(status===408||status===502||status===504){
    return {kind:"unconfirmed",message:`供应商保存未确认（HTTP ${status}）。请先核对供应商列表，不要重复提交。`};
  }
  if(status===422){
    return {kind:"rejected",message:hasInitialKey?
      "供应商配置或初始密钥未通过校验，未保存，请检查输入。":
      "供应商配置未通过校验，未保存，请检查名称、地址与协议。"};
  }
  const known=message?SAFE_REJECT_MESSAGES[message]:undefined;
  if(known){
    return {kind:"rejected",message:`${known}（HTTP ${status}）`};
  }
  if(status===403){
    return {kind:"rejected",message:"当前工作区或权限不允许保存该供应商，未保存。（HTTP 403）"};
  }
  if(status===409){
    return {kind:"rejected",message:"供应商状态冲突或暂不支持该操作，未保存。（HTTP 409）"};
  }
  if(status===503){
    return {kind:"rejected",message:"服务暂时不可用，未保存，请稍后重试。（HTTP 503）"};
  }
  if(status===500){
    return {kind:"rejected",message:"服务端返回错误，保存失败，请检查配置或刷新列表核对。（HTTP 500）"};
  }
  if(status>=400&&status<500){
    return {kind:"rejected",message:`请求被拒绝，未保存，请核对配置后重试。（HTTP ${status}）`};
  }
  return {kind:"unconfirmed",message:`供应商保存未确认（HTTP ${status}）。请先核对供应商列表，不要重复提交。`};
}