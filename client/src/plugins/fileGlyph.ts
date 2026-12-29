import { defineComponent, h, onBeforeUnmount, onMounted, shallowRef } from "vue";
import { neutral, observeGlyph, readGlyph } from "../components/iconkit/fileGlyphClient";

function icon([box,body]: readonly [number,string], size:number) {
  return h("span",{class:"file-ic",style:{width:size+"px",height:size+"px"},"aria-hidden":true},[
    h("svg",{viewBox:"0 0 "+box+" "+box,width:size,height:size,innerHTML:body}),
  ]);
}

// 只有首次载入时创建短时订阅。完整表到达后新文件直接返回原样 VNode。
const PendingGlyph=defineComponent({
  props:{name:{type:String,required:true},dir:Boolean,open:Boolean,size:{type:Number,required:true}},
  setup(props) {
    const draw=shallowRef(readGlyph());
    let off:(()=>void)|undefined;
    onMounted(()=>{
      const refresh=()=>{draw.value=readGlyph();};
      off=observeGlyph(refresh);
      refresh();
    });
    onBeforeUnmount(()=>off?.());
    return ()=>icon(draw.value(props.name,props.dir,props.open),props.size);
  },
});

export function fileGlyph(name:string, dir=false, open=false, size=16) {
  const ready=readGlyph();
  return ready===neutral ? h(PendingGlyph,{name,dir,open,size}) : icon(ready(name,dir,open),size);
}
