type Port=(sid:number,text:string)=>Promise<boolean>;
interface Input {
  session:number;owns:()=>boolean;send:()=>Port|undefined;
  pending:(value:boolean)=>void;notConfirmed:()=>void;
}
const prompt="请为当前任务规划工作流：先说明拆分思路，再用 plan_workflow 给出计划。";
// 和旧版一样仅在用户明确触发时请求规划。使用现有会话发送口，不写草稿、不另造发送链路。
export function workflowPlannerAction(input:Input){
  let busy=false;
  return async ()=>{
    if(busy||!input.owns())return;
    const submit=input.send();
    if(!submit){input.notConfirmed();return;}
    busy=true;input.pending(true);
    try{
      const received=await submit(input.session,prompt);
      if(!received&&input.owns())input.notConfirmed();
    }catch{if(input.owns())input.notConfirmed();}
    finally{busy=false;input.pending(false);}
  };
}
