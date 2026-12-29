import { liveCandidate,type Article } from "./article";

export type Projection={sealed:Article[];tail?:Article};
export type Projector=(value:string)=>Projection|null;
export type ArticleFrame={
  value:string;
  kind:"loading";
}|{
  value:string;
  kind:"original";
}|{
  value:string;
  kind:"native";
  plan:Projection;
};
export interface PlannerClock{
  now():number;
  delay(fn:()=>void,ms:number):number;
  clear(id:number):void;
}

/** 延迟载入轻量静态解析。尾部同一时刻只有一份待提交内容，非追加变化无条件立即替换。
 * 复杂资源内容仍交原插件，它自己有帧闸门，不能再叠加一重延迟。 */
export function createArticleQueue(
  clock:PlannerClock,load:()=>Promise<Projector>,draw:(frame:ArticleFrame)=>void,
){
  let latest="",visible="",last=-Infinity;
  let timer:number|null=null,disposed=false;
  let loading=false,failed=false,parse:Projector|undefined;
  function resetTimer(){
    if(timer!==null){clock.clear(timer);timer=null;}
  }
  function emit(){
    resetTimer();
    if(disposed)return;
    visible=latest;
    if(failed||!liveCandidate(visible)){
      last=-Infinity;
      draw({value:visible,kind:"original"});
      return;
    }
    if(!parse){
      draw({value:visible,kind:"loading"});
      if(!loading){
        loading=true;
        void load().then(result=>{
          if(disposed)return;
          parse=result;
          emit();
        },()=>{
          if(disposed)return;
          failed=true;emit();
        });
      }
      return;
    }
    let plan:Projection|null=null;
    try{plan=parse(visible);}catch{ /* 转交支持交互、资源及错误回退的既有管线 */ }
    last=plan?clock.now():-Infinity;
    draw(plan?{value:visible,kind:"native",plan}:{value:visible,kind:"original"});
  }
  return {
    write(value:string){
      if(disposed)return;
      latest=value;
      if(value===visible){resetTimer();return;}
      if(value.startsWith(visible)&&value.length-visible.length<24&&clock.now()-last<32&&liveCandidate(value)){
        if(timer===null)timer=clock.delay(emit,40);
      }else emit();
    },
    close(){disposed=true;resetTimer();parse=undefined;latest=visible="";},
  };
}
