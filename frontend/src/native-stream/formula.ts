import { defineComponent, h, onBeforeUnmount, ref, watch } from "vue";

/** 公式才加载渲染器与字体。保留原文直至排版完成；切窗、后续内容和解析错误不会留下旧公式。 */
export const MathExpression=defineComponent({
  name:"NativeMathExpression",
  props:{expression:{type:String,required:true},display:Boolean},
  setup(p){
    const node=ref<HTMLElement>();
    let version=0;
    let pending=0;
    watch([node,()=>p.expression,()=>p.display],([el,value,display])=>{
      const local=++version;
      if(pending)cancelAnimationFrame(pending);
      if(!el)return;
      el.textContent=value;
      el.dataset.math="source";
      if(!value||value.length>4096)return;
      pending=requestAnimationFrame(()=>{
        pending=0;
        void import("./mathRenderer").then(({formula})=>{
          if(version!==local||!el.isConnected)return;
          const result=formula(value,display);
          if(!result)return;
          el.replaceChildren(...Array.from(result.childNodes));
          el.dataset.math="ready";
        }).catch(()=>{ /* 无字体/模块时保留可选择的原始 TeX。 */ });
      });
    },{flush:"post"});
    onBeforeUnmount(()=>{version++;cancelAnimationFrame(pending);});
    return ()=>h(p.display?"div":"span",{ref:node,class:["ntr-formula",{"ntr-formula-block":p.display}]});
  },
});
