/** 文件读取仅投影展示；复制始终使用上游完整原文而不是序号处理后的内容。 */
const numbered=/^\s*(\d+)(?:→|\t|:(?: |$)|\| )(.*)$/;
const header=/^文件: .+\(共 (\d+) 行\)/;
const footer=/^\.\.\.\(已截断|^[（(](?:已到文件末尾|显示第|offset=|文件为空)/;
const displayed=/显示第\s*(\d+)\s*[-–]\s*(\d+)\s*行/;
export const readPageSize=128;

export type Reading={
  lines:string[];
  start:number;
  end:number;
  total:number;
  partial:boolean;
};

export function readSource(text:string):Reading {
  const lines=text ? text.split(/\r?\n/) : [];
  if(lines.length>1 && lines[lines.length-1]==="") lines.pop();
  const first=header.exec(lines[0] ?? "");
  const head=first && lines.length>1 ? lines.shift() ?? "" : "";
  const last=lines.length>1 && footer.test(lines[lines.length-1]) ? lines.pop() ?? "" : "";
  const range=displayed.exec(last) ?? displayed.exec(head);
  const initial=numbered.exec(lines[0] ?? "");
  const direct=initial && lines.every(row=>row==="" || numbered.test(row));
  const start=direct && initial ? Number(initial[1]) : Number(range?.[1] ?? 1);
  if(direct) {
    for(let i=0;i<lines.length;i++)lines[i]=numbered.exec(lines[i])?.[2] ?? "";
  }
  const end=range ? Number(range[2]) : start+lines.length-1;
  const total=first && head ? Number(first[1]) : lines.length;
  return {lines,start,end,total,partial:!!head && (start>1 || end<total || !!range)};
}

export function rowSummary(v:Reading,en=false) {
  if(v.partial) return en ? v.start+"–"+v.end+" / "+v.total : "第 "+v.start+"–"+v.end+" 行 / 共 "+v.total+" 行";
  return en ? v.total+(v.total===1?" line":" lines") : v.total+" 行";
}

/** 只为当前页拆分语法词。特别长的单行或巨型令牌串保留纯文本，避免高亮压住输入。 */
export function highlightBudget(lines:readonly string[]) {
  let chars=0;
  for(const row of lines) {
    chars+=row.length;
    if(row.length>12000 || chars>64000) return false;
  }
  return true;
}
