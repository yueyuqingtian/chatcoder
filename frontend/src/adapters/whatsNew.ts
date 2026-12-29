import {updaterState} from "../../../client/src/store/updater.vanilla";
import {makeAboutHost} from "../native-inspector/details";

// 首启信息在主进程按版本消费。主窗口尽早订阅，和“关于”共用同一个幂等初始化，不向主进程再要一次。
export function startUpdates(){
  const host=makeAboutHost();
  return {
    host,
    read:()=>updaterState.getState().pendingWhatsNew,
    version:()=>updaterState.getState().appVersion,
    dismiss:()=>updaterState.getState().dismissWhatsNew(),
  };
}
