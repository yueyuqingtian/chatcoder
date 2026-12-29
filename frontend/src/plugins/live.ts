import { computed, defineComponent, h, onBeforeUnmount, onMounted, shallowRef, watch, watchPostEffect, type PropType } from "vue";
import { type FrameClock, type LiveFeed, liveClock } from "../core/live";
import { watchMotion } from "../core/motion";
import { liveParagraph } from "../core/plainText";
import { LiveArticle } from "./liveArticle";
import type { NativeArticle } from "./nativeArticle";
import type { Projector } from "../core/liveArticle";
import { LiveStatus,type LiveTick } from "./liveStatus";
import { PlainParagraph } from "./transcript";

/** 受控槽位仅向宿主回传容器及当前文本，不访问任意 UI 代码和存储。 */
export type Island=(el:HTMLElement|null,value:string)=>void;
export type LiveHost={
  feed:LiveFeed;
  clock:FrameClock;
  tick:LiveTick;
  listen(resume:()=>void):()=>void;
  reveal(text:string,persisted?:string):string;
  format(text:string):string;
  loadPlan():Promise<Projector>;
  mounted:{mind:Island;rich:Island;waiting:Island;processing:Island};
  measure():void;
};
export const LiveTail=defineComponent({
  name:"LiveTail",
  props:{
    host:{type:Object as PropType<LiveHost>,required:true},
    inline:Boolean,
    indicator:{type:Object as PropType<typeof LiveStatus>,required:true},
    visible:Boolean,english:Boolean,statusLabel:String,workStartMs:Number,
    article:{type:Object as PropType<typeof NativeArticle>,required:true},
    persisted:String,
    paragraph:{type:Object as PropType<typeof PlainParagraph>,default:()=>PlainParagraph},
  },
  setup(props){
    // 宿主按数据源切 key；不得在切线程后沿用前一条动画和旧 DOM。
    const {feed,clock,listen,mounted,reveal,format,measure}=props.host;
    const read=()=>{
      const value=feed.read();
      return {text:reveal(value.text,props.persisted),thinking:props.inline?"":value.thinking.trim()};
    };
    const initial=read();
    const shown=shallowRef(initial),thinking=shallowRef(!!initial.thinking);
    const stream=liveClock(initial,clock,value=>{shown.value=value;});
    const refresh=()=>{
      const value=read();
      thinking.value=!!value.thinking;
      stream.write(value);
    };
    watch(()=>[props.inline,props.persisted],refresh,{flush:"pre"});
    let release:(()=>void)|undefined,stop:(()=>void)|undefined,releaseMotion:(()=>void)|undefined;
    onMounted(()=>{
      releaseMotion=watchMotion(stream.reduce);
      stop=listen(stream.wake);
      release=feed.subscribe(refresh);
      refresh();
    });
    onBeforeUnmount(()=>{
      release?.();stop?.();releaseMotion?.();stream.close();
      for(const sink of Object.values(mounted))sink(null,"");
    });
    const body=computed(()=>format(shown.value.text));
    const checkPlain=liveParagraph();
    const plain=computed(()=>checkPlain(body.value));
    // 旧版代码高亮、公式、资源链接等仍保留 React 上下文，普通文字不跨桥。
    const mind=shallowRef<HTMLElement|null>(null);

    watchPostEffect(()=>mounted.mind(mind.value,thinking.value?shown.value.thinking:""));
    const status=(waiting:boolean)=>h(props.indicator,{
      mountFigure:waiting?mounted.waiting:mounted.processing,
      tick:props.host.tick,visible:props.visible,started:props.workStartMs,english:props.english,
      label:props.statusLabel??(props.english
        ? waiting?"Waiting for a response…":"Working…"
        : waiting?"等待响应…":"处理中…"),
    });
    return ()=>{
      measure();
      const hasBody=!!shown.value.text,hasMind=thinking.value;
      const active=hasBody||hasMind;
      return [
        h("div",{class:"stream-state-slot","data-empty":!hasMind&&hasBody?"true":undefined},[
          h("div",{class:"stream-state-grid"},[
            h("div",{class:"stream-state-layer","data-show":String(hasMind),"aria-hidden":String(!hasMind),ref:mind}),
            h("div",{class:"stream-state-layer","data-show":String(!active),"aria-hidden":String(active)},[
              // 保留既有思考/状态叠层的最小行高，不再同时挂两个吉祥物与计时订阅。
              active?h("div",{class:"turn-status-line bottom-loader-line",key:"placeholder"}):status(true),
            ]),
          ]),
        ]),
        body.value?h("div",{class:"turn-item turn-item-text"},[
          plain.value?h("div",{class:"turn-agent-text",key:"plain"},[
            h("div",{class:"md-body md-body-stream","data-rendered-length":body.value.length},[
              h(props.paragraph,{source:body.value.trimEnd()}),
            ]),
          ]):h(LiveArticle,{key:"rich",view:props.article,source:body.value,host:props.host}),
        ]):null,
        active?h("div",{style:{display:"contents"}},[status(false)]):null,
      ];
    };
  },
});
