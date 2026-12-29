/** 引用的是后续轮次可见的上下文。只展示当前查询范围内的候选，不替用户自动选择。 */
type Mention = {
  kind: "chat" | "collaboration"; id: number; title: string;
  project_id: number | null; project_name: string; archived: boolean; summary_hint: string;
};
export const mentionLimit = 30;
export const mentionMaxSelected = 8;

export function mentionChoices<T extends Mention>(
  rows: readonly T[], roomId: number, projectId: number, allProjects: boolean, includeArchived: boolean,
) {
  if (!Array.isArray(rows)) throw new Error("invalid mention response");
  const keys = new Set<string>();
  const choices: T[] = [];
  for (const row of rows) {
    if (!row || (row.kind !== "chat" && row.kind !== "collaboration") ||
        !Number.isSafeInteger(row.id) || row.id <= 0 || typeof row.title !== "string" ||
        typeof row.project_name !== "string" || typeof row.summary_hint !== "string") continue;
    if ((!allProjects && row.project_id !== projectId) ||
        (!includeArchived && row.archived) || (row.kind === "collaboration" && row.id === roomId)) continue;
    const key = row.kind + ":" + row.id;
    if (keys.has(key)) continue;
    keys.add(key);
    choices.push(row);
    if (choices.length === mentionLimit) break;
  }
  return choices;
}

type Recipient={member_id:string;display_name:string};
const folded=(name:string)=>name.normalize("NFKC").replace(/[\u200b-\u200f\ufeff]/gu,"").toLowerCase();

// plan-co2d-1 引用与示例代码里的名字不能改变草稿收件人。已选姓名只认第一次绑定的成员。
export function memberTargets(prompt:string,members:Recipient[],chosen:string[],pinned?:ReadonlyMap<string,string>){
  const mentions=new Map<string,string>();
  let error="",fence="";
  const clean=prompt.split("\n").map(line=>{
    const marker=line.match(/^\s*(`{3,}|~{3,})/u)?.[1];
    if(fence){
      if(marker&&marker.startsWith(fence)&&line.trim()===marker)fence="";
      return line;
    }
    if(marker){fence=marker;return line;}
    if(/^(?:\s*>|\t| {4})/.test(line))return line;
    return line.replace(/(`+).*?\1|(^|\s)@([^\s，。！？、；：,:!?;]*)/gu,(token:string,inline:string,space:string,name:string)=>{
      if(inline)return token;
      const key=folded(name);
      const found=members.filter(m=>folded(m.display_name)===key);
      if(!key||found.length!==1){error=key?"找不到唯一成员 @"+name+"，请重新选择":"请选择要点名的成员";return token;}
      const id=found[0].member_id;
      if(pinned?.has(key)&&pinned.get(key)!==id){error="成员 @"+name+" 的身份已更改，请删除点名后重新选择";return token;}
      mentions.set(key,id);return space;
    });
  }).join("\n").trim();
  const ids=mentions.size?[...new Set(mentions.values())]:chosen;
  if(ids.some(id=>!members.some(m=>m.member_id===id)))error="接收成员已移除，请重新选择";
  return {ids,prompt:clean,error,mentioned:mentions.size>0,mentions};
}
