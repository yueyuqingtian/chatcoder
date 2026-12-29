/** 一个尾部只开一个时钟。主、侧、线程的正文和思考共用 rAF，不按 token 取消重排。 */
export type Frame={text:string;thinking:string};
export type FrameClock={
  frame(fn:()=>void):number; cancel(id:number):void;
  delay(fn:()=>void,ms:number):number; clear(id:number):void;
  now():number; busy():boolean;
};
export interface LiveFeed {
  read():Frame;
  subscribe(fn:()=>void):()=>void;
}

/** 若切断点在代理对中间，前移或后移到码点边界，避免出现替换符。 */
function portion(value:string,end:number){
  if(end>0&&end<value.length){
    const last=value.charCodeAt(end-1);
    if(last>=0xd800&&last<=0xdbff)end++;
  }
  return value.slice(0,end);
}

export function advance(shown:string,target:string,force=false){
  if(force||shown===target||!target.startsWith(shown))return target;
  const pending=target.length-shown.length;
  // 短词保留逐步显示，连续代码/长行按积压加快，避免每次大增量尾巴再拖十几帧。
  const step=pending>240?Math.max(240,Math.ceil(pending*.5)):Math.max(3,Math.ceil(pending*(pending > 48 ? .36 : .24)));
  return portion(target,shown.length+step);
}

/** 每个通道记录最后增长时刻。思考仍在增长不能把静止的正文一直卡住。
 * 前台静止 96ms 后追平；拖动期间仍最多每 120ms 复查一次，停止增长 600ms 后对齐。 */
export function liveClock(initial:Frame,clock:FrameClock,publish:(frame:Frame)=>void){
  let shown=initial, target=initial;
  let frame:number|null=null,delay:number|null=null,closed=false;
  let bodyAt=0,mindAt=0,minimal=false;
  const waiting=()=>shown.text!==target.text||shown.thinking!==target.thinking;
  const stop=()=>{
    if(frame!==null)clock.cancel(frame);
    if(delay!==null)clock.clear(delay);
    frame=delay=null;
  };
  const schedule=()=>{
    if(!closed&&waiting()&&frame===null&&delay===null)frame=clock.frame(tick);
  };
  function commit(text:string,thinking:string) {
    if(text===shown.text&&thinking===shown.thinking)return;
    shown={text,thinking};
    publish(shown);
  }
  function tick(){
    if(closed)return;
    frame=null;
    const moving=clock.busy(),now=clock.now();
    const line=(current:string,value:string,changed:number)=>{
      const age=now-changed;
      if(moving&&age<600)return current;
      return advance(current,value,moving||minimal||age>=96);
    };
    commit(line(shown.text,target.text,bodyAt),line(shown.thinking,target.thinking,mindAt));
    if(!waiting()||closed)return;
    if(moving)delay=clock.delay(()=>{delay=null;schedule();},120);
    else schedule();
  }
  return {
    write(next:Frame){
      if(closed)return;
      const body=target.text!==next.text,mind=target.thinking!==next.thinking;
      if(!body&&!mind)return;
      const now=clock.now();
      if(body)bodyAt=now;
      if(mind)mindAt=now;
      target=next;
      // 落库、覆盖和清空不能等到运动结束。立即撤下旧正文避免一条消息出现两份。
      if((body&&!next.text.startsWith(shown.text))||(mind&&!next.thinking.startsWith(shown.thinking))){
        commit(next.text.startsWith(shown.text)?shown.text:next.text,
          next.thinking.startsWith(shown.thinking)?shown.thinking:next.thinking);
      }
      if(waiting())schedule();
      else stop();
    },
    // 减弱/关闭动效只取消追字，不取消同帧合并；几何手势期间仍遵循统一挂起与自愈。
    reduce(value:boolean){if(!closed)minimal=value;},
    wake(){
      if(delay!==null){clock.clear(delay);delay=null;}
      schedule();
    },
    close(){closed=true;stop();},
  };
}
