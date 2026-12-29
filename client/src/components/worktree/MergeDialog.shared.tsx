import { type WorktreeMergeDirection, type WorktreeOut } from "../../api/client";

/* ── plan-308-1542 需求3-A：git diff3 冲突标记解析 ──
 *
 * 冲突内容现由 git 产出（`git merge-file --diff3` / 临时工作树 `git merge`），
 * 格式为：
 *   <<<<<<< 主工作区(ours)
 *   ...ours...
 *   ||||||| base
 *   ...base...
 *   =======
 *   ...theirs...
 *   >>>>>>> 工作树(theirs)
 * 解析真实标记比自研 LCS 猜冲突更准（与 git/IDEA 判定一致）。 */

const MARK_OURS = /^<{7}/;

const MARK_BASE = /^\|{7}/;

const MARK_SEP = /^={7}$/;

const MARK_THEIRS = /^>{7}/;

/** 解析 diff3 冲突块；无标记返回空数组（调用方回退到 LCS 启发式）。 */
export function parseConflictMarkers(text: string): Array<{
  startLine: number; endLine: number; oursLines: string[]; baseLines: string[]; theirsLines: string[];
}> {
  const lines = splitLines(text);
  const out: Array<{ startLine: number; endLine: number; oursLines: string[]; baseLines: string[]; theirsLines: string[] }> = [];
  let i = 0;
  while (i < lines.length) {
    if (MARK_OURS.test(lines[i])) {
      const start = i;
      const ours: string[] = [];
      const base: string[] = [];
      const theirs: string[] = [];
      let stage: "ours" | "base" | "theirs" = "ours";
      i++;
      for (; i < lines.length; i++) {
        const ln = lines[i];
        if (MARK_BASE.test(ln) && stage === "ours") { stage = "base"; continue; }
        if (MARK_SEP.test(ln) && stage !== "theirs") { stage = "theirs"; continue; }
        if (MARK_THEIRS.test(ln)) { break; }
        (stage === "ours" ? ours : stage === "base" ? base : theirs).push(ln);
      }
      if(i<lines.length&&stage==="theirs")out.push({ startLine: start, endLine: i, oursLines: ours, baseLines: base, theirsLines: theirs });
    }
    i++;
  }
  return out;
}

/** 内容是否还含未解决冲突标记（提交前校验，与后端 merge_apply 双重防护）。 */
export function hasConflictMarkers(text: string): boolean {
  return /^(<{7}|\|{7}|={7}|>{7})/m.test(text ?? "");
}

/* ── 轻量行级 diff ── */

function splitLines(text: string | null | undefined): string[] {
  if (!text) return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

/** 最长公共子序列的行索引对（用于把两侧变更对齐到 base 的行位置） */
function lcsPairs(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length;
  const m = b.length;
  // 大文件降级：超过阈值不做逐行对齐（避免 O(n*m) 卡顿），按"整体替换"处理
  if (!n || !m || (n+1)*(m+1)>4_000_000) return [];
  // 单块连续内存，不为长文件逐行分配 JS 数组。LCS 最大长度不超过短边。
  const width=m+1;
  const dp=new Uint16Array((n+1)*width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      const k=i*width+j;
      dp[k]=a[i]===b[j]?dp[k+width+1]+1:Math.max(dp[k+width],dp[k+1]);
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      pairs.push([i, j]);
      i++;
      j++;
    } else if (dp[(i+1)*width+j] >= dp[i*width+j+1]) {
      i++;
    } else {
      j++;
    }
  }
  return pairs;
}

type Pair=[number,number];
type Region={start:number;end:number;ours:boolean;theirs:boolean};

/** 一次对齐后从锚点产生有序改动区间。不会为每处冲突再次构造 LCS 矩阵。 */
function changedRanges(base:string[],pairs:Pair[],ours:boolean){
  const ranges:Region[]=[];
  let next=0;
  for(const [row] of pairs){
    if(row>next)ranges.push({start:next,end:row-1,ours,theirs:!ours});
    next=row+1;
  }
  if(next<base.length)ranges.push({start:next,end:base.length-1,ours,theirs:!ours});
  return ranges;
}

export interface ConflictHunk {
  baseStart:number;
  baseEnd:number;
  oursLines:string[];
  theirsLines:string[];
  oursStart?:number;
  theirsStart?:number;
  _markerRange?:[number,number];
}

function project(pairs:Pair[],lines:string[]){
  let next=0;
  return (region:Region)=>{
    while(next<pairs.length&&pairs[next][0]<region.start)next++;
    const first=next===0?0:pairs[next-1][1]+1;
    while(next<pairs.length&&pairs[next][0]<=region.end)next++;
    return {start:first,lines:lines.slice(first,pairs[next]?.[1]??lines.length)};
  };
}

/** 相互重叠的区间合成一块，防止同一段变更被展示和采纳多次。 */
export function computeConflicts(base:string|null,ours:string|null,theirs:string|null):ConflictHunk[]{
  if(!base||base===ours||base===theirs||ours===theirs)return [];
  const b=splitLines(base),o=splitLines(ours),t=splitLines(theirs);
  const oursPairs=lcsPairs(b,o),theirsPairs=lcsPairs(b,t);
  const changes=[...changedRanges(b,oursPairs,true),...changedRanges(b,theirsPairs,false)]
    .sort((left,right)=>left.start-right.start);
  const merged:Region[]=[];
  for(const r of changes){
    const previous=merged.at(-1);
    if(previous&&r.start<=previous.end){
      previous.end=Math.max(previous.end,r.end);
      previous.ours||=r.ours;
      previous.theirs||=r.theirs;
    }else merged.push(r);
  }
  const left=project(oursPairs,o),right=project(theirsPairs,t);
  const out:ConflictHunk[]=[];
  for(const region of merged){
    if(!region.ours||!region.theirs)continue;
    const a=left(region),z=right(region);
    if(a.lines.length===z.lines.length&&a.lines.every((line,i)=>line===z.lines[i]))continue;
    out.push({baseStart:region.start,baseEnd:region.end,oursStart:a.start,theirsStart:z.start,
      oursLines:a.lines,theirsLines:z.lines});
  }
  return out;
}

type Originals={base:string|null;ours:string|null;theirs:string|null};

/** Git 标记优先，明文回退只认精确原稿；手工修改使定位失效时不猜测、不追加、不部分套用。 */
export function applyHunks(text:string,original:Originals,hunks:ConflictHunk[],
  replacement:(h:ConflictHunk)=>string[]):string|null{
  if(!hunks.length)return null;
  const lines=splitLines(text);
  const result:string[]=[];
  let cursor=0;
  const same=(part:string|null)=>text.replace(/\r\n/g,"\n")===(part??"").replace(/\r\n/g,"\n");
  const source=hunks[0]._markerRange?"marker":same(original.base)?"base":
    same(original.ours)?"ours":same(original.theirs)?"theirs":"";
  if(!source)return null;
  for(const hunk of hunks){
    let start:number,end:number;
    if(hunk._markerRange){
      [start,end]=hunk._markerRange;
      if(!MARK_OURS.test(lines[start])||!MARK_THEIRS.test(lines[end]))return null;
      end++;
    }else if(source==="base"){
      start=hunk.baseStart;end=hunk.baseEnd+1;
    }else if(source==="ours"&&hunk.oursStart!=null){
      start=hunk.oursStart;end=start+hunk.oursLines.length;
    }else if(source==="theirs"&&hunk.theirsStart!=null){
      start=hunk.theirsStart;end=start+hunk.theirsLines.length;
    }else return null;
    if(start<cursor||end<start||end>lines.length)return null;
    while(cursor<start)result.push(lines[cursor++]);
    for(const line of replacement(hunk))result.push(line);
    cursor=end;
  }
  while(cursor<lines.length)result.push(lines[cursor++]);
  return result.join(text.includes("\r\n")?"\r\n":"\n");
}

type MergeDialogInput = {
  open: boolean;
  worktree: WorktreeOut | null;
  /** 合并方向：to_main=工作树→主工作区（默认）；from_main=主工作区→工作树 */
  direction?: WorktreeMergeDirection;
  onClose: () => void;
  onMerged: () => void;
};

/** 带行号 + 冲突区间高亮的只读代码栏（plan-308-1542 需求3-B）。
 *  行号让"冲突在哪一行"与 git/IDEA 的口径一致；高亮当前冲突块，便于逐点解决。 */
function NumberedPre({ text, highlight }: { text: string | null; highlight: [number, number] | null }) {
  const lines = (text ?? "").split("\n");
  if (text == null) return <pre className="merge-pre">{`（无此文件）`}</pre>;
  const [hs, he] = highlight ?? [-1, -1];
  return (
    <div className="merge-pre-numbered">
      {lines.map((ln, i) => (
        <div
          className={`merge-codeline${i >= hs && i <= he ? " is-conflict" : ""}`}
          key={i}
        >
          <span className="merge-lineno">{i + 1}</span>
          <span className="merge-codetext">{ln}</span>
        </div>
      ))}
    </div>
  );
}

export { NumberedPre, splitLines };
export type { MergeDialogInput };
