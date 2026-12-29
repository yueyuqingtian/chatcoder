import {computed,defineComponent,onBeforeUnmount,ref,type PropType} from "vue";
import {indexRoomModels} from "../core/roomModelChoices";
import {renderRoomModelPicker} from "./ModelPicker";

export type PickItem={
  value:string;label:string;selectedLabel?:string;disabled?:boolean;hint?:string;
  group?:{key:string;label:string};
};
export type PickView={
  label:string;value:string;options:readonly PickItem[];disabled?:boolean;placeholder?:string;
  source?:string;target?:string|HTMLElement|false;
  choose(value:string):void;opened?(open:boolean):void;
};

/** 按供应商 key 分组，选定态显示限定全名。无效旧值不替换成首项。 */
export const ModelPick=defineComponent({
  name:"RoomModelPick",
  props:{view:{type:Object as PropType<PickView>,required:true}},
  setup(props){
    const opened=ref(false);
    const options=computed(()=>props.view.options);
    const index=computed(()=>indexRoomModels(options.value));
    function visibility(next:boolean){
      if(next===opened.value)return;
      opened.value=next;
      props.view.opened?.(next);
    }
    onBeforeUnmount(()=>visibility(false));
    return ()=>{
      const v=props.view;
      return renderRoomModelPicker({
        index:index.value,source:v.source??"",label:v.label,value:v.value,disabled:!!v.disabled,
        to:v.target,placeholder:v.placeholder,change:v.choose,show:visibility,
      });
    };
  },
});
