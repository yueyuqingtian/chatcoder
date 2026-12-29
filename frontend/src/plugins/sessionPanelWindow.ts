import {
  defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, watch,
  type PropType, type VNode,
} from "vue";

/**
 * 工具卡只能有一个纵向滚动面。交错的执行条目不可折叠成“已完成”，也不宜放进另一个滚动条。
 * 用原外层 .tcard-card-body 的视口和 CSS 行距计算可见段。短表走原始路径，不建立监听器。
 */
const limit=72;
const padding=5;
const selector="button:not([disabled])";
type Input={count:number;at:(index:number)=>VNode};

const PanelWindow=defineComponent({
  name:"SessionPanelWindow",
  props:{input:{type:Object as PropType<Input>,required:true}},
  setup(props) {
    const root=ref<HTMLElement>();
    const ruler=ref<HTMLElement>();
    const start=ref(0);
    const end=ref(10);
    const focused=ref(-1);
    let scroll:HTMLElement|null=null;
    let observer:ResizeObserver|undefined,sections:MutationObserver|undefined;
    let frame=0, origin=0, height=0, stride=0;
    let landing=-1;

    function sync() {
      if (!scroll || stride<=0) return;
      const y=scroll.scrollTop-origin, n=props.input.count;
      start.value=Math.max(0,Math.min(n,Math.floor(y/stride)-padding));
      end.value=Math.max(0,Math.min(n,Math.ceil((y+height)/stride)+padding));
    }
    function measure() {
      const node=root.value;
      if(!node || !scroll || !ruler.value) return;
      // 不读形变的屏幕投影。按未缩放布局坐标求顶边，避免展开动画延迟浮窗和键盘定位。
      let top=0;
      for(let el:HTMLElement|null=node;el && el!==scroll;el=el.offsetParent as HTMLElement|null) top+=el.offsetTop;
      origin=top;
      stride=ruler.value.offsetHeight;
      height=scroll.clientHeight;
      sync();
    }
    function schedule() {
      if(!frame) frame=requestAnimationFrame(()=>{frame=0;measure();});
    }
    function observe() {
      if(!observer || !scroll || !ruler.value) return;
      observer.disconnect();
      observer.observe(ruler.value);
      observer.observe(scroll);
      for(const item of scroll.children) observer.observe(item);
      schedule();
    }
    onMounted(()=>{
      scroll=root.value?.closest<HTMLElement>(".tcard-card-body") ?? null;
      if(!scroll) return;
      scroll.addEventListener("scroll",sync,{passive:true});
      observer=new ResizeObserver(schedule);
      sections=new MutationObserver(observe);
      sections.observe(scroll,{childList:true});
      observe();
      measure();
    });
    onBeforeUnmount(()=>{
      if(frame) cancelAnimationFrame(frame);
      scroll?.removeEventListener("scroll",sync);
      observer?.disconnect();
      sections?.disconnect();
      scroll=null;
    });
    watch(()=>props.input.count,n=>{
      if(focused.value>=n) focused.value=-1;
      schedule();
    },{flush:"post"});

    function keydown(e:KeyboardEvent) {
      if(e.defaultPrevented || e.isComposing || e.keyCode===229 || e.ctrlKey || e.metaKey || e.altKey) return;
      if(!scroll || !stride) return;
      const from=focused.value>=0 ? focused.value : Math.max(0,start.value);
      const distance=Math.max(1,Math.floor(height/stride)-2);
      const last=props.input.count-1;
      const next=e.key==="End" ? last : e.key==="Home" ? 0 : e.key==="ArrowDown" ? from+1 :
        e.key==="ArrowUp" ? from-1 : e.key==="PageDown" ? from+distance : e.key==="PageUp" ? from-distance : null;
      if(next==null) return;
      e.preventDefault();e.stopPropagation();
      const index=Math.max(0,Math.min(last,next));
      // Home/End 的目标可能与当前行相隔数千项。旧行回收产生的 focusout
      // 不是用户离开列表，不能在 Vue 写入新行前把待落点清成 -1。
      landing=index;
      const rowTop=origin+stride*index;
      if(rowTop<scroll.scrollTop) scroll.scrollTop=rowTop;
      else if(rowTop+stride>scroll.scrollTop+height) scroll.scrollTop=rowTop+stride-height;
      focused.value=index;
      sync();
      void nextTick(()=>{
        const item=root.value?.querySelector<HTMLElement>('[data-window-item="'+index+'"]');
        if(landing!==index) return;
        landing=-1;
        if(!item) return;
        (item.querySelector<HTMLElement>(selector) ?? item).focus({preventScroll:true});
      });
    }
    return ()=>{
      const {count,at}=props.input;
      const indices:number[]=[];
      for(let i=start.value;i<Math.min(count,end.value);i++) indices.push(i);
      // 焦点行移出视口仍可用键盘操作；移到外部控件后立即回收。
      const pinned=focused.value;
      if(pinned>=0 && pinned<count && pinned<start.value) indices.unshift(pinned);
      else if(pinned>=end.value && pinned<count) indices.push(pinned);
      return h("div",{
        ref:root,role:"list",tabindex:0,class:"tcard-window","data-window-total":count,
        style:{height:"calc(var(--tcard-step-h) * "+count+" - 2px)"},
        onKeydown:keydown,
        onFocusout:(e:FocusEvent)=>{
          if(landing===-1 && !root.value?.contains(e.relatedTarget as Node|null)) focused.value=-1;
        },
      },[
        h("span",{ref:ruler,"aria-hidden":"true",style:{position:"absolute",height:"var(--tcard-step-h)",width:"0px"}}),
        ...indices.map(i=>h("div",{
          key:i,role:"listitem",class:"tcard-window-slot",tabindex:-1,
          "data-window-item":i,"aria-posinset":i+1,"aria-setsize":count,
          style:{top:"calc(var(--tcard-step-h) * "+i+")"},
          onFocusin:()=>{focused.value=i;},
        },[at(i)])),
      ]);
    };
  },
});

export function panelRows<T>(name:string,rows:readonly T[],draw:(item:T,index:number)=>VNode):VNode[] {
  if(rows.length<=limit) return rows.map(draw);
  return [h(PanelWindow,{key:name,input:{count:rows.length,at:(i:number)=>draw(rows[i],i)}})];
}
