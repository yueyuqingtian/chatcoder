import { defineComponent,h,ref,onMounted,onBeforeUnmount,watch,type PropType } from "vue";
import { glyph } from "../design/glyph";
import { watchMotion } from "../core/motion";
import {motion} from "../core-plugins/motion";
import "./thinking.css";

type Busy=()=>boolean;
const busy={type:Function as PropType<Busy>,required:true} as const;

// 忽略流末尾空行；只取当前行的尾段，绝不为一行预览对数万字符逐次分行、计数或创建超宽 DOM。
function tail(text:string){
  const trimmed=text.trimEnd();
  const offset=trimmed.lastIndexOf("\n")+1;
  const start=Math.max(offset,trimmed.length-2048);
  const low=trimmed.charCodeAt(start);
  return {offset,line:trimmed.slice(start+(low>=0xdc00&&low<=0xdfff?1:0)),start};
}

export const Ticker=defineComponent({
  name:"ThinkingPreview",
  props:{text:{type:String,required:true},placeholder:{type:String,default:"正在深入思考…"},busy},
  setup(p){
    const viewport=ref<HTMLElement>(),strip=ref<HTMLElement>(),line=ref<HTMLElement>();
    let last=tail(p.text);
    const current=ref(last.line),previous=ref("");
    let frame=0,dx=0,prevX=0,rate=0,updated=performance.now(),swap=0,ms=160;
    let origin=0,panAt=0,panMs=180,viewWidth=0;
    let target=0,height=18,observer:ResizeObserver|undefined;
    let minimal=true,stopMotion:(()=>void)|undefined,stopLayout:(()=>void)|undefined;
    function wake(){if(!frame)frame=requestAnimationFrame(tick);}
    function tick(now:number){
      frame=0;
      if(!line.value||!strip.value)return;
      // Live generation is what we display, not a reason to suppress painting. Resume once geometry settles.
      if(motion.isActive())return;
      let dy=0;
      if(previous.value){
        const progress=minimal?1:Math.min(1,Math.max(0,(now-swap)/ms));
        if(progress===1)previous.value="";
        else dy=-height*(1-Math.pow(1-progress,3));
      }
      // 只给最后一小段做过渡。整行突发、快速重放和窗口恢复都不会留下数秒的积压。
      if(!previous.value&&dx!==target){
        const t=minimal?1:Math.max(0,Math.min(1,(now-panAt)/panMs));
        dx=t===1?target:target-(target-origin)*Math.pow(1-t,3);
      }
      line.value.style.transform="translate3d("+(-dx)+"px,0,0)";
      strip.value.style.transform="translate3d(0,"+dy+"px,0)";
      if(previous.value||dx!==target)wake();
    }
    function resize(){
      if(!line.value||!viewport.value)return;
      const width=viewport.value.clientWidth;
      const next=Math.max(0,line.value.scrollWidth-width);
      if(target!==next||viewWidth!==width){
        // 初次载入和改变容器时直接定位；扩写时最多平移四分之一窗宽或 144px。
        const distance=Math.min(144,width/4);
        origin=dx=minimal||viewWidth!==width||next<dx?next:Math.max(dx,next-distance);
        viewWidth=width;
        target=next;
        panAt=performance.now();
        panMs=rate>80?140:180;
      }
      height=line.value.offsetHeight||18;
      wake();
    }
    watch(()=>p.text,(text,before)=>{
      const next=tail(text),now=performance.now(),dt=(now-updated)/1000;
      if(dt>.008){
        const change=Math.max(0,text.length-before.length)/dt;
        rate=rate ? .65*rate+.35*change : change;
      }
      updated=now;
      if(next.offset<last.offset||text.length<before.length){
        previous.value="";origin=dx=target;
      }else if(next.offset>last.offset&&last.line){
        if(!previous.value&&!minimal){
          prevX=dx;previous.value=current.value;swap=now;ms=rate>80?90:160;
        }
        origin=dx=0;panAt=now;
      }
      last=next;current.value=next.line;
      wake();
    });
    onMounted(()=>{
      if(!viewport.value||!line.value)return;
      stopLayout=motion.subscribe(active=>{if(!active)wake();});
      stopMotion=watchMotion(value=>{
        minimal=value;
        if(value){previous.value="";origin=dx=target;}
        wake();
      });
      observer=new ResizeObserver(resize);observer.observe(viewport.value);observer.observe(line.value);resize();
    });
    onBeforeUnmount(()=>{stopMotion?.();stopLayout?.();observer?.disconnect();cancelAnimationFrame(frame);});
    return ()=>h("span",{class:"thinking-ticker",ref:viewport,"aria-live":"off"},[
      h("span",{class:"thinking-ticker-strip",ref:strip},[
        previous.value&&h("span",{class:"thinking-ticker-line is-prev",key:"old","aria-hidden":true,
          style:{transform:"translate3d("+(-prevX)+"px,0,0)"}},previous.value),
        h("span",{class:"thinking-ticker-line",ref:line,key:"active"},current.value||p.placeholder),
      ]),
    ]);
  },
});

export const Body=defineComponent({
  name:"ThinkingText",
  props:{text:{type:String,required:true}},
  setup(p){
    const root=ref<HTMLElement>();
    let frame=0,stick=true,manual=false;
    function scroll(){
      const el=root.value;
      if(!el)return;
      const remaining=el.scrollHeight-el.scrollTop-el.clientHeight;
      if(manual&&remaining>=8)return;
      manual=false;stick=remaining<24;
    }
    function wheel(e:WheelEvent){
      const el=root.value;
      if(e.deltaY<0&&el&&el.scrollHeight>el.clientHeight){stick=false;manual=true;}
    }
    function follow(){
      if(!stick||frame)return;
      frame=requestAnimationFrame(()=>{
        frame=0;
        if(stick&&root.value)root.value.scrollTop=root.value.scrollHeight;
      });
    }
    watch(()=>p.text,follow,{flush:"post"});
    onMounted(()=>{
      root.value?.addEventListener("wheel",wheel,{capture:true,passive:true});
      follow();
    });
    onBeforeUnmount(()=>{
      root.value?.removeEventListener("wheel",wheel,{capture:true});
      cancelAnimationFrame(frame);
    });
    return ()=>h("div",{class:"tc-output thinking-output",ref:root,tabindex:0,role:"region","aria-label":"思考正文",onScroll:scroll},
      [h("pre",{class:"tc-plain thinking-pre"},p.text)]);
  },
});

export function summary(text:string,open:boolean,active:boolean,usage:string|undefined,busy:Busy){
  return [
    h("span",{class:"tc-icon"},[glyph("draft",16)]),
    h("span",{class:["tc-verb",active&&"text-shine"]},active?"正在思考":"思考过程"),
    usage&&h("span",{class:"tc-meta"},usage),
    active&&h("span",{class:"thinking-ticker-wrap"},[
      h("span",{class:"thinking-breath-dot"}),!open&&h(Ticker,{text,busy}),
    ]),
    h("span",{class:["tc-chevron",open&&"open"]},[glyph("",11,"m9 5 7 7-7 7")]),
  ];
}
