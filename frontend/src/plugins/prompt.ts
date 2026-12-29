import {defineComponent,h,onBeforeUnmount,onMounted,ref,watch,type PropType} from "vue";

/** 输入内核使用同一原生 textarea（系统候选、选择范围、原生撤销与文件粘贴）。
 * 控件由 Naive 外壳提供；输入中不叠加第二个测高或滚动容器。 */
export type PromptView={
  text:string;
  placeholder:string;
  expanded:boolean;
  controls?:string;
  selected?:string;
};
export type KeyInput=Pick<KeyboardEvent,"key"|"metaKey"|"shiftKey"|"altKey"|"ctrlKey"|"preventDefault">;
export type PromptEvents={
  attach(el:HTMLTextAreaElement|null):void;
  paste(event:ClipboardEvent):void;
  wheel(event:WheelEvent):void;
  key(event:KeyInput):void;
  input(el:HTMLTextAreaElement):void;
};
export const PromptField=defineComponent({
  name:"PromptField",
  props:{
    view:{type:Object as PropType<PromptView>,required:true},
    events:{type:Object as PropType<PromptEvents>,required:true},
  },
  setup(props){
    const field=ref<HTMLTextAreaElement>();
    let composing=false;
    function sync(){
      const el=field.value;
      // 不在普通回显、工具栏改宽或选词时重新设置 value；保留浏览器的光标与撤销栈。
      if(el&&!composing&&el.value!==props.view.text)el.value=props.view.text;
    }
    onMounted(()=>{sync();props.events.attach(field.value!);});
    onBeforeUnmount(()=>props.events.attach(null));
    watch(()=>props.view.text,sync,{flush:"post"});
    function input(){
      if(field.value)props.events.input(field.value);
    }
    return ()=>{
      const {view,events}=props;
      return h("textarea",{
        ref:field,class:"composer-input","data-prompt-renderer":"vue",
        "aria-haspopup":"listbox","aria-expanded":String(view.expanded),
        "aria-controls":view.controls,"aria-activedescendant":view.selected,
        placeholder:view.placeholder,spellcheck:false,rows:1,
        onPaste:events.paste,onWheel:events.wheel,onInput:input,
        onCompositionstart:()=>{composing=true;},
        onCompositionend:()=>{
          composing=false;
          if(field.value&&field.value.value!==props.view.text)input();
        },
        onKeydown:(e:KeyboardEvent)=>{
          if(!composing&&!e.isComposing&&e.keyCode!==229)events.key(e);
        },
      });
    };
  },
});
