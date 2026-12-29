import type {NativeScope,NativeProfile,NativeModel,NativeProfileState} from "./scope";

export type NativeProfileResolution={state:"ready"|"failed";profile:NativeProfile|undefined};
export type AttachmentCapability="unknown"|"ordinary"|"isolated-text"|"isolated-disabled";
/** 与 server-rs/src/registry.rs:177 及 ta3_dispatch.rs:193 严格一致的 TA3 手动纯文本发送契约。 */
export const TA3_SEND_CONTRACT="ta3_manual_text_v1";
export const TA3_SEND_INTENT="manual_text_v1";
const TA3_ALLOWED_MODES=new Set(["agent","readonly","chat","plan","workflow"]);
const REVISION_RE=/^[a-f0-9]{64}$/;
export type Ta3SendInput={
  modelId:number|null|undefined;
  mode:string|null|undefined;
  attachmentsCount:number;
  refsCount:number;
  manual:boolean;
  session?:NativeScope["sessions"][number]|null;
  project?:NativeScope["projects"][number]|null;
};
export function isTa3Model<T extends Pick<NativeModel,"api_format">>(model?:T|null):model is T&{api_format:"ta3"}{
  return model?.api_format==="ta3";
}
function ta3WorkspaceRoot(session:NativeScope["sessions"][number]):string{
  const raw=(session as {workspace_root?:unknown}).workspace_root;
  return typeof raw==="string"?raw.trim():"";
}
function ta3ModelReason(profile:NativeProfile|undefined,model:NativeModel,en:boolean,_purpose:"chat"|"room"):string{
  if(!profile?.isolated||!profile.keyStorage||!profile.checkModels)
    return en?"Ta+3 requires the isolated Windows desktop runtime with verified send authorization.":"Ta+3 仅支持已核对授权的 Windows 桌面端手动发送。";
  if(!model.is_active||model.provider_active===false)
    return en?"Select an active model first.":"请先选择可用模型。";
  if(model.desktop_send_contract!==TA3_SEND_CONTRACT||model.provider_authorized!==true||model.desktop_reason==="ta3_dispatch_unavailable")
    return en?"Ta+3 dispatch is unavailable. Sign in with a personal org and re-sync the model catalog.":"Ta+3 当前模型暂无可用发送授权，请确认已登录个人组织并重新同步目录。";
  if(model.desktop_compatible!==true||model.has_api_key===true||!!model.base_url||!REVISION_RE.test(model.provider_revision??""))
    return en?"Ta+3 model authorization could not be verified. Refresh and sync a personal org catalog.":"Ta+3 模型发送授权未能核对，请刷新并确认已登录个人组织且重新同步目录。";
  return "";
}
function ta3ScopeReason(session:NativeScope["sessions"][number]|null|undefined,project:NativeScope["projects"][number]|null|undefined,en:boolean):string{
  if(project?.archived)
    return en?"Restore the archived project before using Ta+3.":"请先恢复归档项目后再使用 Ta+3 发送。";
  if(project?.is_worktree)
    return en?"Ta+3 supports main project sessions only, not worktrees.":"Ta+3 仅支持主项目会话，不支持工作树会话。";
  if(session){
    if(session.status!=="active")
      return en?"Restore the session before using Ta+3.":"Ta+3 仅支持当前活跃主会话。";
    if(session.fork_parent_id!=null)
      return en?"Ta+3 does not support forked sessions.":"Ta+3 暂不支持分叉会话。";
    if(!!session.worktree_path||!!ta3WorkspaceRoot(session))
      return en?"Ta+3 supports main project sessions only, not worktrees.":"Ta+3 仅支持主项目会话，不支持工作树或自定义工作区。";
  }
  return "";
}
export function isTa3Eligible(s:Pick<NativeScope,"profile"|"models">,modelId:number|null|undefined):boolean{
  const model=s.models.find(m=>m.id===modelId);
  return !!model&&isTa3Model(model)&&ta3ModelReason(s.profile,model,false,"chat")==="";
}
/** 送信前按 Rust ta3_dispatch.rs 与 generation.rs 实际契约做预检。 */
export function ta3SendError(s:Pick<NativeScope,"profile"|"models"|"language">,input:Ta3SendInput):string{
  const model=s.models.find(m=>m.id===input.modelId);
  if(!model||!isTa3Model(model))return "";
  const en=s.language==="en";
  const modelErr=ta3ModelReason(s.profile,model,en,"chat");
  if(modelErr)return modelErr;
  const mode=input.mode??"";
  if(!TA3_ALLOWED_MODES.has(mode))
    return en?"Ta+3 supports Agent, Read only, Chat, or Plan mode only.":"Ta+3 不支持当前任务类型。";
  if(input.refsCount && (!model.desktop_agent_tools || mode==="chat"))
    return en?"Ta+3 references require an authorized tool mode.":"Ta+3 引用需要已授权的工具模式，请切换模式后再发送。";
  return ta3ScopeReason(input.session,input.project,en);
}

const closed=():NativeProfile=>({isolated:true,protocols:[],git:false,checkModels:false,textUploads:false});
/** plan-20261218-w03：正式窗口握手未完成或失败按第三态处理，绝不能按未隔离普通档开放旧上传。 */
export async function nativeProfileState():Promise<NativeProfileResolution>{
  const formal=typeof window!=="undefined"&&window.location?.protocol==="chatcoder-ui:";
  const loader=typeof window!=="undefined"?window.chatcoderAPI?.getNativeCapabilities:undefined;
  if(typeof loader!=="function"){
    return formal?{state:"failed",profile:closed()}:{state:"ready",profile:undefined};
  }
  try{
    const profile=await loader();
    if(profile&&profile.isolated===true&&Array.isArray(profile.protocols)&&profile.protocols.every(p=>typeof p==="string"))
      return {state:"ready",profile:{isolated:true,
        ...("release" in profile && profile.release === true ? { release: true } : {}),
        protocols:[...profile.protocols],checkModels:profile.checkModels===true,
        git:profile.git===true,textUploads:profile.textUploads===true,
        imageUploads:"imageUploads" in profile&&profile.imageUploads===true&&profile.textUploads===true,
        keyStorage:"keyStorage" in profile&&profile.keyStorage===true,
        antigravityAccounts:"antigravityAccounts" in profile&&profile.antigravityAccounts===true,
        traeAccounts:"traeAccounts" in profile&&profile.traeAccounts===true,
        codexAccounts:"codexAccounts" in profile&&profile.codexAccounts===true}};
  }catch{/* 启动能力未经确认时不假设已有授权。 */}
  return {state:"failed",profile:closed()};
}
export async function nativeProfile():Promise<NativeProfile|undefined>{
  return (await nativeProfileState()).profile;
}
export function attachmentCapability(scope:Pick<NativeScope,"profile"|"profileState">):AttachmentCapability{
  const state:NativeProfileState|undefined=scope.profileState;
  if(state==="pending"||state==="failed")return "unknown";
  if(!scope.profile){
    const bridged=typeof window!=="undefined"&&(window.location?.protocol==="chatcoder-ui:"||typeof window.chatcoderAPI?.getNativeCapabilities==="function");
    return state==="ready"&&!bridged?"ordinary":"unknown";
  }
  return scope.profile.textUploads===true?"isolated-text":"isolated-disabled";
}
export function unavailable(s:NativeScope,modelId:number|null|undefined,purpose:"chat"|"room"="chat"){
  const en=s.language==="en";
  const profile=s.profile;
  const model=s.models.find(m=>m.id===modelId);
  // TA3 严格按后端投影与桌面个人组织单轮契约放行；不放宽普通供应商，也不把 TRAE 当作回退。
  if(isTa3Model(model)){
    const modelErr=ta3ModelReason(profile,model,en,purpose);
    if(modelErr || purpose==="room")return modelErr;
    const session=s.sessionId!=null?s.sessions.find(x=>x.id===s.sessionId):undefined;
    const projectId=session?.project_id??s.projectId;
    const project=projectId!=null?s.projects.find(p=>p.id===projectId):undefined;
    const scopeErr=ta3ScopeReason(session,project,en);
    if(scopeErr)return scopeErr;
    if(session&&(typeof session.permission_mode!=="string"||!TA3_ALLOWED_MODES.has(session.permission_mode)))
      return en?"Ta+3 supports Agent, Read only, Chat, or Plan mode only.":"Ta+3 不支持当前任务类型。";
    return "";
  }
  if(!profile)return "";
  if(model?.desktop_reason==="account_unavailable")
    return en?"Check your account and refresh the model catalog.":"账号未授权或已过期，请在模型设置中核对登录状态并同步模型。";
  if(model?.provider_authorized===true){
    if(model.desktop_send_contract===TA3_SEND_CONTRACT)
      return en?"Refresh the model and authorization.":"模型协议与发送契约不一致，请刷新并核对模型授权。";
    // plan-ui02-1 房间派发由 Rust attach_room 再核对项目、房间和模型凭据。
    if(profile.keyStorage&&profile.checkModels&&model.desktop_compatible&&model.is_active&&model.provider_active!==false&&
        REVISION_RE.test(model.provider_revision??""))return "";
    return en?"Refresh the model and authorization.":"请刷新并核对模型与发送授权。";
  }
  if(!profile.protocols.length)return en?"No authorized model is available.":"请在模型设置中授权发送，或启用本机模型服务。";
  if(!model||!model.is_active||model.provider_active===false)return en?"Select an active model first.":"请先选择可用模型。";
  if(profile.checkModels&&!model.desktop_compatible)return en?"This model is not enabled by the desktop host.":"此模型与桌面端已授权的服务不匹配。";
  return "";
}
