/** 只有肯定的未接收才允许继续找活动轮次。未知回执不能解释为“没有收到”。 */
export function receipt(value:{ok?:boolean;queued?:boolean;error?:string}|null|undefined){
  if(value?.ok===true&&value.queued===true)return "accepted";
  if(value?.ok===false&&value.queued===false&&value.error==="turn_not_running")return "stopped";
  return "unknown";
}
export const uncheckedInput="未收到明确的发送回执。请先核对会话内容，再决定是否重新发送。";
export function inputRequestId(){
  return typeof crypto!=="undefined"&&crypto.randomUUID?crypto.randomUUID():
    "msg-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2);
}
