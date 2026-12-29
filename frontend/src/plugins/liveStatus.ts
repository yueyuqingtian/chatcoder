/** 热字与秒级读数分开。只有屏幕上实际可见的唯一一行订阅共享节拍。 */
import { createTextVNode, defineComponent, h, onBeforeUnmount, onMounted, ref, watchPostEffect, type PropType } from "vue";
import type { Island } from "./live";
import { workDuration } from "../core/workDuration";

export type LiveTick=(fn:(now:number)=>void)=>()=>void;
export const LiveStatus=defineComponent({
  name:"LiveStatus",
  props:{
    mountFigure:{type:Function as PropType<Island>,required:true},
    tick:{type:Function as PropType<LiveTick>,required:true},
    label:{type:String,required:true},
    started:Number,
    visible:Boolean,
    english:Boolean,
  },
  setup(p){
    const figure=ref<HTMLElement>();
    const now=ref(Date.now());
    onMounted(()=>p.mountFigure(figure.value??null,""));
    onBeforeUnmount(()=>p.mountFigure(null,""));
    watchPostEffect(close=>{
      if(!p.visible || !p.started || p.started<=0)return;
      now.value=Date.now();
      close(p.tick(time=>{now.value=time;}));
    });
    return ()=>{
      const elapsed=(p.english?"· Working ":"· 已工作 ")+workDuration(now.value-(p.started??now.value),p.english);
      return h("div",{class:"turn-status-line bottom-loader-line","data-live-status":"vue"},[
        h("span",{ref:figure,style:{display:"contents"},"aria-hidden":"true"}),
        h("span",{class:"thinking-block-status text-shine",role:"status","aria-live":"polite"},
          [createTextVNode(p.label)]),
        p.started && p.started>0 ? h("span",{class:"loader-worktime",role:"timer","aria-live":"off"},
          [createTextVNode(elapsed)]) : null,
      ]);
    };
  },
});
