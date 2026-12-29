/** 合并的只是折叠行提示，不删工具记录。正文的有序明细始终由时间线提供。 */
export type CallLabel={key:string;text:string};
export type Pulse={group:string;text:string;count:number};
export type Clock={schedule(fn:()=>void,delay:number):number;cancel(handle:number):void};
const wall:Clock={schedule:(fn,delay)=>window.setTimeout(fn,delay),cancel:id=>window.clearTimeout(id)};

/** 只记上次末尾、新增数和最近一条，不复制调用列表。不能因工具批量到达反复延后计时。 */
export function makePreviewClock(show:(pulse:Pulse|undefined)=>void,clock:Clock=wall){
  let owner:string|undefined,last:string|undefined,length=0,enabled=false;
  let handle:number|undefined,version=0,waiting:Pulse|undefined;
  function cancel(){
    version++;
    if(handle!==undefined)clock.cancel(handle);
    handle=undefined;
    waiting=undefined;
  }
  function paint(pulse:Pulse){
    const token=version;
    // 低频操作留足阅读时间，繁忙期合并在同一时间窗内的多次调用，不高速闪字。
    handle=clock.schedule(()=>{
      if(version!==token)return;
      handle=undefined;
      const batch=waiting;
      waiting=undefined;
      if(batch)paint(batch);
      else show(undefined);
    },pulse.count>1?640:1000);
    show(pulse);
  }
  function sync(group:string,calls:readonly CallLabel[],live:boolean){
    const end=calls.length;
    const tail=calls[end-1];
    // 首屏、重新可见、换组、历史重取及前插更早页，均不得把旧操作误记为新调用。
    const replay=!live||!enabled||owner!==group||end<length||(length>0&&calls[length-1]?.key!==last);
    const added=end-length;
    owner=group;
    enabled=live;
    last=tail?.key;
    length=end;
    if(replay){
      const wasPlaying=handle!==undefined;
      cancel();
      if(wasPlaying)show(undefined);
      return;
    }
    if(added<=0||!tail)return;
    const batch:Pulse={group,text:tail.text,count:added+(waiting?.count??0)};
    if(handle===undefined)paint(batch);
    else waiting=batch;
  }
  function dispose(){
    cancel();
    owner=last=undefined;
    enabled=false;
    length=0;
  }
  return {sync,dispose};
}

export function pulseText(pulse:Pulse){
  return pulse.count===1?pulse.text:"新增 "+pulse.count+" 项 · 最近："+pulse.text;
}
