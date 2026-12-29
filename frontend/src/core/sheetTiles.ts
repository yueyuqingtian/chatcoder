/** 工作表位置使用默认步长 + 例外位置前缀和；不为百万空行逐行建对象。 */
export type Cell = {row:number;col:number;text:string;style:Record<string, string|number>};
export type Region = {cells:Cell[];merges:number[][];widths:Record<number,number>;heights:Record<number,number>};
export type Segment = {index:number;start:number;size:number};
export type Block = {row:number;col:number;key:string};
export type Tile = {cells:Map<string,Cell>;merges:number[][]};
export type Lookup = (row:number,col:number,signal:AbortSignal)=>Promise<Region>;

export function columnName(index:number) {
  let label="";
  for(index++;index>0;index=Math.floor((index-1)/26))label=String.fromCharCode(65+(index-1)%26)+label;
  return label;
}

export function axis(count:number,step:number,sizes:Map<number,number>) {
  const keys=[...sizes.keys()].filter(i=>i>=0&&i<count).sort((a,b)=>a-b);
  const delta=[0];
  for(const i of keys)delta.push(delta[delta.length-1]+sizes.get(i)!-step);
  const at=(i:number)=>{
    let lo=0,hi=keys.length;
    while(lo<hi){
      const mid=(lo+hi)>>>1;
      if(keys[mid]<i)lo=mid+1; else hi=mid;
    }
    return i*step+delta[lo];
  };
  const locate=(px:number)=>{
    let lo=0,hi=count;
    while(lo<hi){
      const mid=Math.floor((lo+hi)/2);
      if(at(mid+1)<=px)lo=mid+1; else hi=mid;
    }
    return Math.min(lo,Math.max(0,count-1));
  };
  const window=(start:number,length:number,extra:number):Segment[]=>{
    if(!count||length<=0)return [];
    const first=Math.max(0,locate(start)-extra);
    const stop=Math.min(count,locate(start+length)+extra+1);
    const result:Segment[]=[];
    let current=at(first);
    for(let i=first;i<stop;i++){
      const size=sizes.get(i)??step;
      result.push({index:i,start:current,size});current+=size;
    }
    return result;
  };
  return {at,locate,window,total:at(count)};
}

export function cover(rows:Segment[],cols:Segment[]):Block[]{
  const ret:Block[]=[];
  if(!rows.length||!cols.length)return ret;
  for(let row=Math.floor(rows[0].index/200)*200;row<=rows[rows.length-1].index;row+=200)
    for(let col=Math.floor(cols[0].index/50)*50;col<=cols[cols.length-1].index;col+=50)
      ret.push({row,col,key:row+":"+col});
  return ret;
}

/** 请求按块去重；在同一块内滚动不取消。离开、切表、销毁时即使底层忽略取消也不能回写。 */
export class SheetTiles {
  readonly loaded=new Map<string,Tile>();
  readonly widths=new Map<number,number>();
  readonly heights=new Map<number,number>();
  readonly failures=new Map<string,string>();
  private readonly jobs=new Map<string,AbortController>();
  private wanted=new Map<string,Block>();
  constructor(private readonly read:Lookup,private readonly publish:(dimensions:boolean)=>void,
    private readonly capacity=12,private readonly parallel=3){}
  update(blocks:Block[]) {
    this.wanted=new Map(blocks.map(b=>[b.key,b]));
    for(const [key,ac] of this.jobs){
      if(!this.wanted.has(key)){ac.abort();this.jobs.delete(key);}
    }
    for(const key of this.failures.keys())if(!this.wanted.has(key))this.failures.delete(key);
    for(const {key} of blocks){
      const hit=this.loaded.get(key);
      if(hit){this.loaded.delete(key);this.loaded.set(key,hit);}
    }
    this.trim();
    this.pump();
  }
  private trim(){
    // 极小缩放遇到超宽窗口时完整保留可见块；其余情况下上限为 12。
    for(const key of this.loaded.keys()){
      if(this.loaded.size<=Math.max(this.capacity,this.wanted.size))break;
      if(!this.wanted.has(key))this.loaded.delete(key);
    }
  }
  private pump(){
    for(const {row,col,key} of this.wanted.values()){
      if(this.jobs.size>=this.parallel)return;
      if(this.jobs.has(key)||this.loaded.has(key)||this.failures.has(key))continue;
      const ac=new AbortController();
      this.jobs.set(key,ac);
      this.read(row,col,ac.signal).then(data=>{
        if(ac.signal.aborted)return;
        const cells=new Map<string,Cell>();
        for(const item of data.cells){
          if(item.text||Object.keys(item.style??{}).length)cells.set(item.row+":"+item.col,item);
        }
        let changed=false;
        const sizes=(entries:Record<number,number>,map:Map<number,number>,base:number)=>{
          for(const [id,n] of Object.entries(entries)){
            if(!Number.isFinite(n)||n<=0||!Number.isSafeInteger(+id))continue;
            if((map.get(+id)??base)===n)continue;
            if(n===base)map.delete(+id);else map.set(+id,n);
            changed=true;
          }
        };
        sizes(data.heights,this.heights,28);sizes(data.widths,this.widths,96);
        this.loaded.set(key,{cells,merges:data.merges});
        this.trim();
        this.publish(changed);
      }).catch(e=>{
        if(!ac.signal.aborted){this.failures.set(key,String(e));this.publish(false);}
      }).finally(()=>{
        if(this.jobs.get(key)!==ac)return;
        this.jobs.delete(key);this.pump();
      });
    }
  }
  retry(){this.failures.clear();this.pump();this.publish(false);}
  clear(){
    this.update([]);this.loaded.clear();this.widths.clear();this.heights.clear();
  }
}
