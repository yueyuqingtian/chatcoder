import { defineComponent,h,onBeforeUnmount,ref,watch,type PropType,type VNode } from "vue";
import { NButton,NTooltip } from "naive-ui";
type Action={label:string;invoke?:()=>void;nativeActivate?:(event:MouseEvent)=>void};

// 顶栏与浮窗只保留一个已显名的按键。兼容需要原生捕获的拖动入口。
let activeHint:(()=>void)|undefined;
export function useCommandHint(source:()=>Action){
    const visible=ref(false);
    let focused=false,hovered=false,timer=0;
    function hide(){
      window.clearTimeout(timer);
      timer=0;
      visible.value=false;
      if(activeHint===close)activeHint=undefined;
    }
    function close(){
      hovered=focused=false;
      hide();
    }
    function update(){
      if(!(focused||hovered)||!source().invoke){hide();return;}
      if(timer||visible.value)return;
      if(activeHint!==close)activeHint?.();
      activeHint=close;
      timer=window.setTimeout(()=>{
        timer=0;
        if((hovered||focused)&&source().invoke)visible.value=true;
      },360);
    }
    // 同一位置会在设置/历史间切换动作，不能显示切换前的说明。
    watch(()=>source().label,close);
    watch(()=>!!source().invoke,close);
    onBeforeUnmount(close);

    const events={
        onMouseenter:()=>{hovered=true;update();},
        onMouseleave:()=>{hovered=false;update();},
        onFocus:(e:FocusEvent)=>{
          focused=e.currentTarget instanceof HTMLElement&&e.currentTarget.matches(":focus-visible");
          update();
        },
        onBlur:()=>{focused=false;update();},
        onKeydown:(e:KeyboardEvent)=>{
          if(e.key!=="Escape"||e.isComposing||e.keyCode===229)return;
          if(visible.value){e.preventDefault();e.stopPropagation();}
          close();
        },
    };
    function wrap(trigger:()=>VNode){
      return h(NTooltip,{
        class:"wb-window-hint",role:"tooltip",placement:"bottom",trigger:"manual",
        disabled:!source().invoke,show:!!source().invoke&&visible.value,
        style:{pointerEvents:"none",maxWidth:"min(420px,88vw)",overflowWrap:"anywhere"},
        arrowStyle:{pointerEvents:"none"},contentStyle:{pointerEvents:"none"},keepAliveOnHover:false,
      },{default:()=>source().label,trigger});
    }
    return {wrap,events,close};
}

const WindowCommand=defineComponent({
  name:"WindowCommand",
  props:{
    item:{type:Object as PropType<Action>,required:true},
    cls:{type:String,required:true},
    draw:{type:Function as PropType<() => VNode|VNode[]>,required:true},
    extra:{type:Object as PropType<Record<string,unknown>>,required:true},
  },
  setup(props){
    const hint=useCommandHint(()=>props.item);
    return ()=>hint.wrap(()=>h(NButton,{
        class:props.cls,attrType:"button",size:"small",disabled:!props.item.invoke,quaternary:true,
        style:{"-webkit-app-region":"no-drag"},"aria-label":props.item.label,...props.extra,
        ...hint.events,
        onClick:(event:MouseEvent)=>{hint.close();if(props.item.nativeActivate)props.item.nativeActivate(event);else props.item.invoke?.();},
      },{default:props.draw}));
  },
});

export function command(item:Action,cls:string,draw:()=>VNode|VNode[],extra:Record<string,unknown>={}){
  return h(WindowCommand,{item,cls,draw,extra});
}
