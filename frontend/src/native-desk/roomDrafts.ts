import {computed,reactive,ref,type ComputedRef} from "vue";
import type {Room} from "../../../client/src/components/collaboration/model";
import type {NativeScope} from "../native/scope";

type Anchor={workspace:number|null;project:number;room:number};
function windowBook(){
  return {
    texts:reactive(new Map<string,string>()),
    busy:ref(false),revision:ref(0),
    back:undefined as Anchor|undefined,
  };
}
const books=new WeakMap<NativeScope,ReturnType<typeof windowBook>>();
const key=(room:Room)=>room.project+":"+room.id;

// 仅在当前窗口内保存文字。不缓存房间授权、账号、附件或历史；回到设置前的房间时，先从服务端重新核对归属。
export function roomDrafts(scope:NativeScope,active:ComputedRef<Room|undefined>){
  const book=books.get(scope)??windowBook();
  books.set(scope,book);
  const draft=computed({
    get:()=>active.value?book.texts.get(key(active.value))??"":"",
    set:(text:string)=>{
      const room=active.value;
      if(!room||room.archived)return;
      if(text)book.texts.set(key(room),text);
      else book.texts.delete(key(room));
    },
  });
  function afterSettings(list:Room[]){
    const prev=book.back;
    book.back=undefined;
    if(!prev||scope.projectId!==prev.workspace)return;
    return list.find(row=>!row.archived&&row.id===prev.room&&row.project===prev.project);
  }
  function remember(){
    const room=active.value;
    book.back=scope.route==="settings"&&room&&!room.archived?{
      workspace:scope.projectId,project:room.project,room:room.id,
    }:undefined;
  }
  function restoreQueued(room:Room,prompt:string){
    const name=key(room);
    book.texts.set(name,[book.texts.get(name),prompt].filter(Boolean).join("\n\n"));
  }
  function acknowledge(room:Room,sent:string){
    if(book.texts.get(key(room))===sent)book.texts.delete(key(room));
  }
  return {draft,restoreQueued,afterSettings,remember,acknowledge,busy:book.busy,revision:book.revision};
}
