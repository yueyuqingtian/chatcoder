import {toRaw} from "vue";
import type {NativeScope} from "../native/scope";
const intents=new WeakSet<NativeScope>();
/** 跨插件仅传“打开微应用分类”的一次性导航意图，不传安装包，不触发导入/启动。 */
export function openMicroCategory(scope:NativeScope){
  const key=toRaw(scope);intents.add(key);scope.navigate("market");
  if(scope.route!=="market")intents.delete(key);
}
export function takeMicroCategory(scope:NativeScope){return intents.delete(toRaw(scope));}
