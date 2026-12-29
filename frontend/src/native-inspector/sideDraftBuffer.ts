/** 侧对话未发送文字只保存在当前工作台内存，不保存附件/主对话引用，不落盘。 */
type Pending=Readonly<{text:string}>;
const stores=new WeakMap<object,Map<string,Pending>>();
export function sideDraftBuffer(host:object){
  let map=stores.get(host);if(!map){map=new Map();stores.set(host,map);}
  const entries=map;
  return {
    read(key:string|undefined){return key?entries.get(key):undefined;},
    edit(key:string|undefined,text:string){if(!key)return;if(!text){entries.delete(key);return;}entries.set(key,{text});},
    // 只清发送时的版本：晚回执不清另一会话，也不清后来重新编辑的同文草稿。
    settled(key:string|undefined,version:Pending|undefined){if(key&&version&&entries.get(key)===version)entries.delete(key);},
    forget(key:string|undefined){if(key)entries.delete(key);},
  };
}
