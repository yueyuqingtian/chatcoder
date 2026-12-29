/** 声明连续纸面的几何位置；滚动只二分可见行，不逐页申请 canvas。 */
export interface PageSize {width:number;height:number}
interface Row {start:number;end:number;top:number;height:number;used:number}
export interface Slot extends PageSize {num:number;left:number;top:number}
export interface Layout {rows:Row[];total:number;paperWidth:number;area:number}
const gutter=16,rowGap=24,padding=16;
export function paginate(count:number,box:number,scale:number,natural:(page:number)=>PageSize):Layout{
  const area=Math.max(1,box-2*padding);let top=padding,used=0,height=0,start=1,widest=area;
  const rows:Row[]=[];
  function end(at:number){if(at<start)return;rows.push({start,end:at,top,height,used});widest=Math.max(widest,used);top+=height+rowGap;}
  for(let i=1;i<=count;i++){
    const size=natural(i),w=size.width*scale,h=size.height*scale;
    if(i>start&&used+gutter+w>area+.01){end(i-1);start=i;used=0;height=0;}
    used+=w+(i===start?0:gutter);height=Math.max(height,h);
  }
  end(count);return {rows,area,total:Math.max(0,top-rowGap+padding+12),paperWidth:Math.ceil(widest+2*padding)};
}
export function windowPages(layout:Layout,top:number,height:number,scale:number,natural:(n:number)=>PageSize):Slot[]{
  const rows=layout.rows,margin=Math.min(350,height*.4),min=Math.max(0,top-margin),max=top+height+margin;
  let a=0,b=rows.length;
  while(a<b){const m=(a+b)>>1;if(rows[m].top+rows[m].height<min)a=m+1;else b=m;}
  const out:Slot[]=[];
  for(let i=a;i<rows.length&&rows[i].top<=max;i++){
    const row=rows[i];let left=padding+Math.max(0,(layout.area-row.used)/2);
    for(let n=row.start;n<=row.end;n++){
      const raw=natural(n),width=raw.width*scale,h=raw.height*scale;
      out.push({num:n,left,top:row.top,width,height:h});left+=width+gutter;
    }
  }
  return out;
}
/** 在同一文档内排队栅格绘制。取消离屏队列项，正在绘制的任务由页组件终止。 */
export type Schedule=(run:()=>Promise<void>)=>(()=>void);
export function scheduler(limit=3){
  const queue:Array<()=>Promise<void>>=[];let busy=0;
  function pump(){while(busy<limit&&queue.length){const op=queue.shift()!;busy++;void op().finally(()=>{busy--;pump();});}}
  const schedule:Schedule=op=>{queue.push(op);pump();return ()=>{const i=queue.indexOf(op);if(i>=0)queue.splice(i,1);};};
  return schedule;
}