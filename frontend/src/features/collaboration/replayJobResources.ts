import {resourcesFor,resourcePayload,type SharedResources} from "../../../../client/src/components/collaboration/inputResources";
import type {Agent} from "../../../../client/src/components/collaboration/model";
const plain=(v:unknown,max:number):v is string=>typeof v==="string"&&!!v.trim()&&v.length<=max&&!/[\u0000-\u001f\u007f]/.test(v);
function relative(v:unknown){return plain(v,1024)&&!v.includes(":")&&!v.startsWith("/")&&!v.startsWith("\\\\")&&v.split(/[\\/]/).every(k=>!!k&&k!=="."&&k!==".."&&!k.startsWith("."));}
/** 只重放同轮已保存的数据形状；不继承登录、工具权限、隐含工作区授权或其它成员的拓展。 */
export function memberReplayResources(source:SharedResources|null|undefined,agent:Agent){
  if(source==null)return {files:[],paths:[],sessions:[],extensions:[],body:{}};
  const {attachments:a,project_refs:p,session_refs:s=[],extensions:e}=source;
  if(!Array.isArray(a)||a.length>64||!a.every(f=>f&&plain(f.file_id,180)&&plain(f.filename,255))||
    !Array.isArray(p)||p.length>64||!p.every(f=>f&&relative(f.path))||!Array.isArray(s)||s.length>8||
    !s.every(r=>r&&(r.kind==="chat"||r.kind==="collaboration")&&Number.isSafeInteger(r.id)&&r.id>0&&plain(r.title,255))||
    !Array.isArray(e)||e.length>64||!e.every(x=>x&&(x.kind==="skill"||x.kind==="mcp")&&plain(x.name,240)&&Array.isArray(x.agents)))return;
  const scoped=resourcesFor(source,agent);if(!scoped)return;
  return {files:scoped.attachments.map(f=>({file_id:f.file_id,filename:f.filename})),paths:scoped.project_refs.map(f=>f.path),
    sessions:(scoped.session_refs||[]).map(s=>({kind:s.kind,id:s.id,title:s.title})),extensions:scoped.extensions.map(e=>({...e,agents:[agent]})),
    body:resourcePayload(scoped)};
}
