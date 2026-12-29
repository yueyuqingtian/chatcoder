/** Vue 和兼容壳共享一个调度策略；每个可见尾部单独持有其队列和运动订阅。 */
import type { FrameClock } from "../../../frontend/src/core/live";
import { isBusy, subscribe } from "./bus";

export const browserClock:FrameClock={
  busy:isBusy,
  now:()=>performance.now(),
  frame:fn=>requestAnimationFrame(fn),
  cancel:id=>cancelAnimationFrame(id),
  delay:(fn,ms)=>window.setTimeout(fn,ms),
  clear:id=>window.clearTimeout(id),
};
export function onIdle(resume:()=>void){
  return subscribe(active=>{if(!active)resume();});
}
