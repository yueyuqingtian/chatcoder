import type {GitDiffOut} from "../../../../client/src/api/client.timelineTypes";

type Hunk={start:number;end:number;header:string;patch?:string};
export function hunks(input:GitDiffOut){
  const raw=input.text.split("\n");
  if(raw.at(-1)==="")raw.pop();
  const sections:Hunk[]=[];
  const head=/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
  let first=-1,multiple=false;
  if(!input.new&&!input.binary){
    for(let i=0;i<raw.length;i++){
      if(first>=0&&raw[i].startsWith("diff --git "))multiple=true;
      if(!head.test(raw[i]))continue;
      if(first===-1)first=i;
      else sections[sections.length-1].end=i;
      sections.push({start:i,end:raw.length,header:raw[i]});
    }
  }
  const headers=raw.slice(0,Math.max(0,first));
  if(!input.truncated&&!multiple&&headers.some(l=>l.startsWith("--- "))&&headers.some(l=>l.startsWith("+++ "))){
    const prefix=headers.join("\n")+"\n";
    for(const h of sections)h.patch=prefix+raw.slice(h.start,h.end).join("\n")+"\n";
  }
  if(sections.length===0)sections.push({start:0,end:raw.length,header:""});
  return {raw,sections,headers,multiple};
}
export type Cell={line:number;value:string;change:string};
type Pair={before?:Cell;after?:Cell};
// plan-ui06-1 只计算当前可见范围内的对齐行，暂存仍使用原始统一差异块。
export function splitRows(header:string,raw:string[],start:number,limit:number){
  const positions=/^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(header);
  let left=Number(positions?.[1]??1),right=Number(positions?.[2]??1);
  const rows:Pair[]=[],removed:Cell[]=[],added:Cell[]=[];
  function flush(){
    for(let n=0;n<Math.max(removed.length,added.length);n++)rows.push({before:removed[n],after:added[n]});
    removed.length=added.length=0;
  }
  for(let i=start;i<limit;i++){
    const line=raw[i],value=line.slice(1)||" ";
    if(line.startsWith("-")){
      if(added.length)flush();
      removed.push({line:left++,value,change:"-"});
    }else if(line.startsWith("+"))added.push({line:right++,value,change:"+"});
    else if(line.startsWith(" ")){
      flush();
      rows.push({before:{line:left++,value,change:""},after:{line:right++,value,change:""}});
    }else if(line.startsWith("\\")){
      const previous=added.at(-1)??removed.at(-1);
      if(previous)previous.value+=" "+line;
    }
  }
  flush();
  return rows;
}

/** 仅 hunk 内实际源码消耗旧/新行号；新增文件不吞掉首字符。 */
export function unifiedRows(header:string,raw:string[],start:number,end:number,isNew:boolean){
  const match=/^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(header);
  let numbered=!!match,left=Number(match?.[1]??1),right=Number(match?.[2]??1);
  return raw.slice(start,end).map((text,index)=>{
    const i=start+index,sign=text.charAt(0);
    if(text.startsWith("diff --git "))numbered=false;
    const meta=!isNew&&(!numbered||![" ","+","-"].includes(sign));
    const row={i,code:isNew||meta?text:text.slice(1),meta,before:null as number|null,after:null as number|null,
      sign:isNew||sign===" "?"":sign,change:isNew?"+":sign==="+"||sign==="-"?sign:""};
    if(isNew)row.after=i+1;else if(!meta){if(sign!=="+")row.before=left++;if(sign!=="-")row.after=right++;}
    return row;
  });
}
