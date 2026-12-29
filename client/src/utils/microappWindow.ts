/** 旧入口只提供提示渠道；会话与实例的完整生命周期由公共无框架模块管理。 */
import { notify } from "../store/toast";
import {openMicroAppWindow as openWindow,type MicroAppWindowTarget} from "./microappWindowCore";
export {microAppWindowAvailable,type MicroAppWindowTarget} from "./microappWindowCore";

export function openMicroAppWindow(target:MicroAppWindowTarget):Promise<boolean>{
  return openWindow(target,text=>notify.error(text));
}
