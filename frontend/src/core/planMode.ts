/** 计划确认返回的是“服务端实际变更”，不是授予本地默认权限的信号。
 * 只在同一会话、模式没被用户修改时合并一次有明确语义的响应。 */
export function planMode(
  submitted:string|null|undefined,
  current:string|null|undefined,
  accepted:boolean,
  reply:{ok:boolean;mode?:string;permission_mode?:string|null},
){
  if(!accepted||reply?.ok!==true||reply.mode!=="confirmed"||submitted!==current)return;
  const next=reply.permission_mode;
  if(next==="agent")return submitted==="plan"?"agent":undefined;
  if(next==="readonly")return next;
  if(next==="plan"&&current!=="readonly")return next;
  return;
}
