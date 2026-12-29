import { shallowRef } from "vue";

type Session=Readonly<{sessionId:string}>;
type Action={
  readonly name:string;
  label?():string;
  description?():string;
  available(session:Session):boolean;
  ui:{readonly kind:"action";run(session:Session):void};
};

// plan-20261217-kernel：只实现 commandUi.register 的同步 action 子集，不接收上传清单中的动作。
// 授权表按本地编译对象的引用锁定；没有模型 RPC、主机命令或草稿写入接口。
export function commandScope(signal:AbortSignal,approved:Action,hostNames:readonly string[]){
  const command=shallowRef<Action>();
  const {name}=approved;
  if(!/^[a-z][a-z0-9-]{0,63}$/.test(name)||hostNames.includes(name)||approved.ui.kind!=="action")
    throw Error("命令名称冲突或类型不受支持");
  const snapshot=Object.freeze({
    name,label:approved.label?.bind(approved),description:approved.description?.bind(approved),
    available:approved.available.bind(approved),ui:Object.freeze({kind:"action" as const,run:approved.ui.run.bind(approved.ui)}),
  });
  function revoke(){command.value=undefined;}
  if(!signal.aborted)signal.addEventListener("abort",revoke,{once:true});
  function register(row:Action){
    if(row!==approved||signal.aborted)throw Error("命令未获授权");
    if(command.value)throw Error("客户端命令已注册");
    const entry=command.value=Object.freeze({...snapshot});
    return ()=>{if(command.value===entry)revoke();};
  }
  // 生成候选和执行时分别投影；菜单显示后切换工作区或撤权，旧行都不再有效。
  function candidate(sessionId:string,stillCurrent:()=>boolean){
    const entry=command.value;
    if(!entry||signal.aborted)return;
    const valid=()=>command.value===entry&&!signal.aborted&&stillCurrent();
    const session=Object.freeze({sessionId});
    try{
      if(!valid()||!entry.available(session))return;
      return Object.freeze({
        name:entry.name,label:entry.label?.()??entry.name,description:entry.description?.(),
        invoke(){
          try{
            if(!valid()||!entry.available(session)||!valid())return false;
            entry.ui.run(session);
            return valid();
          }catch{return false;}
        },
      });
    }catch{return;}
  }
  return Object.freeze({register,candidate,get enabled(){return !!command.value;}});
}
