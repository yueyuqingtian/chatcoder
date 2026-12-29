/** 只接受一张纯文字 GFM 表。链接、强调、内联代码、HTML、起止正文交完整渲染器。 */
type Node={type:string;children?:Node[];value?:string;align?:unknown[]|null};
type Align="left"|"right"|"center"|null;
export type Grid={head:string[];body:string[][];align:Align[]};

export function tableCandidate(text:string){
  return text.length<=140000&&/^\s{0,3}\|.*\r?\n {0,3}\| *:?-+/u.test(text)&&
    !/[<>$@\[\\]|https?:|www\./i.test(text);
}


/** plan-20261216：只走单表、每行都有首尾管线、列数相同的纯文字子集。
 * 有潜在 Markdown 语义或不确定空白时交给原 GFM 解析器，不用猜测补列或去除标记。
 */
export function plainGrid(source:string):Grid|null{
  if(!source.startsWith("|")||source.length>140000||
    /[^\p{L}\p{N}\p{M}\p{So}\p{Pd} |:,./"'()，、。！：；（）【】+%？!?=\r\n-]/u.test(source)||
    /(?:https?:|www\.|mailto:)/i.test(source))return null;
  const end=source.endsWith("\n")?(source.endsWith("\r\n")?source.length-2:source.length-1):source.length;
  let pos=0;
  // GFM 只剥除管线两侧的普通空格，保留文字内部连续空格。先限制列数再分配。
  function read(width:number):string[]|null{
    let stop=source.indexOf("\n",pos);
    if(stop<0||stop>=end)stop=end;
    const start=pos;
    pos=stop+1;
    if(stop<end&&source[stop-1]==="\r")stop--;
    if(stop-start<2||source[start]!=="|"||source[stop-1]!=="|")return null;
    const cells:string[]=[];
    let from=start+1;
    while(from<stop){
      if(cells.length>=width)return null;
      const bar=source.indexOf("|",from);
      if(bar<0||bar>=stop)return null;
      let first=from,last=bar;
      while(first<last&&source[first]===" ")first++;
      while(last>first&&source[last-1]===" ")last--;
      const cell=source.slice(first,last);
      if(cell.includes("\r"))return null;
      cells.push(cell);
      from=bar+1;
    }
    return cells;
  }
  const head=read(36);
  if(!head?.length||pos>=end)return null;
  const columns=read(head.length);
  if(!columns||columns.length!==head.length)return null;
  const align:Align[]=[];
  for(const col of columns){
    if(!/^:?-+:?$/.test(col))return null;
    align.push(col.startsWith(":")?(col.endsWith(":")?"center":"left"):col.endsWith(":")?"right":null);
  }
  const body:string[][]=[];
  while(pos<end){
    if(body.length>=5000||(body.length+2)*head.length>50000)return null;
    const cells=read(head.length);
    if(!cells||cells.length!==head.length)return null;
    body.push(cells);
  }
  return {head,align,body};
}

export function projectTable(root:Node):Grid|null{
  const only=root.children?.[0];
  if(root.type!=="root"||root.children?.length!==1||only?.type!=="table"||
     !only.children?.length||only.children.length>5001||!only.align?.length||
     only.align.length>36||only.children.length*only.align.length>50000)return null;
  if(only.align.some(key=>key!==null&&key!=="center"&&key!=="left"&&key!=="right"))return null;
  const rows:string[][]=[];
  for(const row of only.children){
    if(row.type!=="tableRow"||row.children?.length!==only.align.length)return null;
    const out:string[]=[];
    for(const cell of row.children){
      if(cell.type!=="tableCell"||!cell.children||cell.children.length>1)return null;
      const item=cell.children[0];
      if(item&&(item.type!=="text"||typeof item.value!=="string"))return null;
      out.push(item?.value??"");
    }
    rows.push(out);
  }
  const [head,...body]=rows;
  return {head,body,align:only.align as Align[]};
}

export function markdownGrid(data:Grid){
  const line=(row:string[])=>"| "+row.map(s=>s.replace(/\r?\n/g," ").replace(/\|/g,"\\|").trim()).join(" | ")+" |";
  const align=data.align.map(a=>a==="center"?":---:":a==="right"?"---:":a==="left"?":---":"---");
  return [data.head,align,...data.body].map(line).join("\n");
}

export function csvGrid(data:Grid){
  const cell=(text:string)=>/[",\r\n]/.test(text)?'"'+text.replace(/"/g,'""')+'"':text;
  return "\uFEFF"+[data.head,...data.body].map(row=>row.map(cell).join(",")).join("\r\n");
}

/** 每行先估高，再用单行观测修正 Fenwick 树。滚动不逐个扫描长表。 */
export function rowMetrics(count:number,estimated=42){
  const values=new Float64Array(count+1);
  const base=new Float64Array(count).fill(estimated);
  for(let i=1;i<=count;i++)values[i]=(i&-i)*estimated;
  function offset(end:number){
    let sum=0;
    for(let i=Math.min(end,count);i>0;i-=i&-i)sum+=values[i];
    return sum;
  }
  function locate(y:number){
    let index=0;
    for(let step=2**Math.floor(Math.log2(Math.max(1,count)));step;step>>=1){
      const next=index+step;
      if(next<=count&&values[next]<=y){index=next;y-=values[next];}
    }
    return Math.max(0,Math.min(index,count-1));
  }
  function measure(index:number,height:number){
    if(!Number.isInteger(index)||index<0||index>=count||!Number.isFinite(height)||height<=0)return 0;
    const change=height-base[index];
    if(Math.abs(change)<.25)return 0;
    base[index]=height;
    for(let i=index+1;i<=count;i+=i&-i)values[i]+=change;
    return change;
  }
  function windowOf(y:number,height:number){
    const start=Math.max(0,locate(y)-10);
    const end=Math.min(count,locate(y+Math.max(0,height))+11);
    return {start,end,before:offset(start),after:offset(count)-offset(end)};
  }
  return {measure,offset,locate,windowOf};
}
