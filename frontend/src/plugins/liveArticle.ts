import { defineComponent,h,onBeforeUnmount,shallowRef,watch,watchPostEffect,type PropType } from "vue";
import { createArticleQueue,type ArticleFrame } from "../core/liveArticle";
import type { LiveHost } from "./live";
import type { NativeArticle } from "./nativeArticle";

/** 此分支只处理非纯文本，无 URL、HTML、外部资源和编辑能力。
 * 旧专用内容由原 React 宿主挂入独占容器，两种渲染器从不写同一个子树。 */
export const LiveArticle=defineComponent({
  name:"StreamingArticle",
  props:{
    host:{type:Object as PropType<LiveHost>,required:true},
    source:{type:String,required:true},
    view:{type:Object as PropType<typeof NativeArticle>,required:true},
  },
  setup(props){
    const {clock,loadPlan,mounted}=props.host;
    const frame=shallowRef<ArticleFrame>({kind:"loading",value:""});
    const original=shallowRef<HTMLElement|null>(null);
    const queue=createArticleQueue(clock,loadPlan,next=>{frame.value=next;});
    watch(()=>props.source,value=>queue.write(value),{immediate:true});
    watchPostEffect(()=>mounted.rich(original.value,original.value?frame.value.value:""));
    onBeforeUnmount(()=>{queue.close();mounted.rich(null,"");});
    return ()=>{
      const item=frame.value;
      if(item.kind==="original")return h("div",{key:"original",ref:original,class:"turn-agent-text"});
      const attrs={class:"md-body md-body-stream","data-rendered-length":item.value.length};
      return h("div",{key:"formatted",class:"turn-agent-text"},[
        item.kind==="loading"
          ?h("div",{...attrs,"aria-busy":"true","data-rich-state":"loading",style:{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}},item.value)
          :h("div",{...attrs,"data-text-renderer":"vue-rich","data-live-article":"native"},[
            h(props.view,{sealed:item.plan.sealed,tail:item.plan.tail}),
          ]),
      ]);
    };
  },
});
