/** 小窗只渲染可见尾部。倒序读到最早的一组工具时仍需合并整组，避免漏报操作数。 */
export type MiniItem<Attachment> =
  | { kind:"user"; messageId:number; sessionId:number; key:string; text:string; atts:Attachment[] }
  | { kind:"ai"; key:string; text:string }
  | { kind:"tools"; key:string; count:number; last:string }
  | { kind:"image"; key:string; url:string; title:string }
  | { kind:"error"; key:string; text:string };

type Message = {
  id:number;
  session_id:number;
  thread_id?:unknown;
  sender_type:string;
  msg_type:string;
  content:Record<string,unknown>;
};
export function miniHistory<Attachment,M extends Message>(messages:readonly M[],max:number,
  textOf:(value:M["content"])=>string,attachments:(value:Record<string,unknown>)=>Attachment[],
):MiniItem<Attachment>[] {
  if(!Number.isSafeInteger(max)||max<=0)return [];
  const tail:MiniItem<Attachment>[]=[];
  let count=0,first=0,last="";
  function flush(){
    if(count)tail.push({kind:"tools",key:"t"+first,count,last});
    count=0;
    return tail.length>=max;
  }
  for(let i=messages.length-1;i>=0&&tail.length<max;i--){
    const row=messages[i];
    if(row.thread_id!=null)continue;
    const data=(row.content??{}) as Record<string,unknown>;
    if(row.sender_type==="user"){
      // 空用户行也终止工具组；不能把它两侧的调用合成一组。
      if(flush())break;
      const text=textOf(row.content).trim(),atts=attachments(data);
      if(text||atts.length)tail.push({kind:"user",key:"u"+row.id,text,atts,messageId:row.id,sessionId:row.session_id});
      continue;
    }
    if(row.sender_type!=="agent")continue;
    if(row.msg_type==="tool_call"){
      if(data.tool==="suggest_next_task"||data.tool==="SuggestNextTask")continue;
      if(!count)last=typeof data.tool==="string"?data.tool:"";
      first=row.id;
      count++;
      continue;
    }
    if(row.msg_type==="text"&&!data.thinking){
      const text=textOf(row.content).trim();
      if(!text)continue;
      if(flush())break;
      tail.push({kind:"ai",key:"a"+row.id,text});
    }else if(row.msg_type==="error"){
      if(flush())break;
      tail.push({kind:"error",key:"e"+row.id,text:textOf(row.content).trim()||"执行出错"});
    }else if(row.msg_type==="tool_result"){
      const img=data.image as {url?:unknown;title?:unknown}|null;
      if(typeof img?.url==="string"&&img.url){
        if(flush())break;
        tail.push({kind:"image",key:"i"+row.id,url:img.url,title:typeof img.title==="string"?img.title:"截图"});
      }
    }
  }
  if(tail.length<max)flush();
  return tail.reverse();
}
