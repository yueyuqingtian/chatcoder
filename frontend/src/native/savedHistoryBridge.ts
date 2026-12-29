import {onScopeDispose} from "vue";
import type {MessageOut} from "../../../client/src/api/client";
import type {NativeScope} from "./scope";
import type {NativeTranscriptModel} from "../native-stream/types";
import {sameSavedToolTarget,type SavedToolTarget} from "../native-stream/savedToolEdit";
import {openSavedHistoryDiff,registerSavedHistoryReader,type SavedHistoryKey,type SavedHistoryPrepared} from "../native-inspector/savedHistoryDiff";

type Reader=NonNullable<NativeTranscriptModel["savedToolEdit"]>;
type Receipt=SavedHistoryPrepared&{key:SavedHistoryKey};
type TitleSource=(message:MessageOut,target:SavedToolTarget)=>SavedHistoryPrepared["title"];
/** 文件名只表示一次查看意图；保存内容仍由现有会话阅读器逐条核验，不从 DOM 或 panel 参数取数据。 */
export function connectSavedHistory(scope:NativeScope,reader:Reader,generation:()=>number,prepareTitle?:TitleSource){
  let prepared:Receipt|undefined;
  const unregister=registerSavedHistoryReader(scope,key=>{
    const p=prepared;
    return p&&p.current()&&key.projectId===p.key.projectId&&key.sessionId===p.key.sessionId&&
      key.turnId===p.key.turnId&&key.messageId===p.key.messageId&&key.callKey===p.key.callKey?p:undefined;
  });
  onScopeDispose(unregister);
  return (message:MessageOut,event:MouseEvent,visible:()=>boolean)=>{
    const target=reader.target(message),projectId=scope.projectId,revision=reader.revision,gen=generation();
    if(!event.isTrusted||!target||!projectId||!visible())return false;
    const key=Object.freeze({projectId,sessionId:target.session,turnId:target.turn,messageId:target.message,callKey:target.callKey});
    const current=()=>scope.projectId===projectId&&scope.sessionId===target.session&&reader.revision===revision&&
      generation()===gen&&visible()&&sameSavedToolTarget(reader.target(message),target);
    // 准备窗口仅限此次同步可信点击；旧消息、伪造的行或重放面板参数不能再次领取。
    const handoff=prepareTitle?.(message,target);
    prepared={key,current,read:signal=>reader.read(message,current,signal),
      title:handoff?(guard)=>current()?handoff(guard):undefined:undefined};
    try{return openSavedHistoryDiff(scope,key);}finally{prepared=undefined;}
  };
}
