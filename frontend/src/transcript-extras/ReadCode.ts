import {
  Fragment, Transition, computed, defineComponent, h, nextTick, ref, watch, type PropType, type VNode,
} from "vue";
import { NButton } from "naive-ui";
import { useEnglish } from "../theme";
import { readPageSize as size, readSource, rowSummary, highlightBudget } from "../core/readSource";
import { glyph } from "../design/glyph";
import { passiveTip } from "../design/passiveTip";
import "./readCode.css";

export type CodePreview={
  path:string;text:string;name:string;wrap:boolean;
  box:number;icon:string;copyIcon:string;
  highlight:(path:string,lines:string[])=>string[]|null;
  toggle:()=>void;copy:(en:boolean)=>Promise<void>;
};

const tip=passiveTip("top",340,"min(360px, 85vw)");
const head=12,tail=4;
const wrapIcon="M3 6h18 M3 12h15a3 3 0 1 1 0 6h-4 M16 16l-2 2 2 2 M3 18h7";
const plainIcon="M3 6h12 M3 12h18 M18 9l3 3-3 3 M3 18h12";

type Segment={from:number;lines:string[];html:string[]|null};
function codeRows(block:Segment,first:number):VNode[] {
  return block.lines.map((row,i)=>{
    const index=block.from+i;
    // HTML 仅来自宿主已登记语言的本地高亮器；无语法/超大输入直接走 Vue 纯文本。
    const html=block.html?.[i];
    return h("div",{class:"cv-line",key:index},[
      h("span",{class:"cv-ln"},String(first+index)),
      html ? h("code",{class:"cv-code hljs",innerHTML:html}) : h("code",{class:"cv-code"},row||" "),
    ]);
  });
}

/** 保留普通代码块的前 12 + 后 4 预览。只在长正文展开后启用分段，
 *  整篇模式传递单一文本节点，可连续选择；复制操作始终读取完整原始回执。 */
export const ReadCode=defineComponent({
  name:"ReadCode",
  props:{model:{type:Object as PropType<CodePreview>,required:true}},
  setup(props){
    const en=useEnglish();
    const body=ref<HTMLElement>(),pager=ref<HTMLElement>(),fold=ref<HTMLButtonElement>();
    const expanded=ref(false),continuous=ref(false),page=ref(0);
    const text=computed(()=>props.model.text);
    const path=computed(()=>props.model.path);
    const highlighter=computed(()=>props.model.highlight);
    const source=computed(()=>readSource(text.value));
    const count=computed(()=>source.value.lines.length);
    const last=computed(()=>Math.max(0,Math.ceil(count.value/size)-1));
    const paged=computed(()=>expanded.value && count.value>size*2);
    const all=computed(()=>source.value.lines.join("\n"));
    const segment=(from:number,to:number):Segment=>{
      const lines=source.value.lines.slice(from,to);
      return {from,lines,html:highlightBudget(lines) ? highlighter.value(path.value,lines) : null};
    };
    const first=computed(()=>segment(0,count.value>head+tail ? head : count.value));
    const end=computed(()=>segment(count.value-tail,count.value));
    const middle=computed(()=>paged.value
      ? segment(page.value*size,(page.value+1)*size)
      : segment(head,count.value-tail));
    const label=(zh:string,english:string)=>en.value?english:zh;
    watch([text,path],()=>{
      expanded.value=false;continuous.value=false;page.value=0;
    });
    function reset(){
      void nextTick(()=>body.value?.scrollTo({left:0,top:0,behavior:"instant"}));
    }
    function show(open:boolean) {
      const long=count.value>size*2;
      expanded.value=open;continuous.value=false;page.value=0;
      if(!long)return;
      reset();
      void nextTick(()=>{
        if(open) pager.value?.querySelector<HTMLElement>("[data-next]")?.focus({preventScroll:true});
        else {
          const button=fold.value;
          if(button && body.value) {
            const view=body.value;
            view.scrollTop=button.getBoundingClientRect().bottom-view.getBoundingClientRect().bottom+10;
            button.focus({preventScroll:true});
          }
        }
      });
    }
    function jump(index:number){
      if(continuous.value || index<0 || index>last.value || index===page.value)return;
      page.value=index;
      reset();
    }
    function navigate(e:KeyboardEvent){
      if(e.isComposing || e.keyCode===229 || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey
          || continuous.value)return;
      const next=e.key==="ArrowLeft"?page.value-1:e.key==="ArrowRight"?page.value+1:
        e.key==="Home"?0:e.key==="End"?last.value:null;
      if(next==null)return;
      e.preventDefault();e.stopPropagation();jump(next);
    }
    function control(id:string,title:string,child:string|VNode,click:()=>void,off=false){
      return tip(title,()=>h(NButton,{
        ["data-"+id]:"",size:"small",quaternary:true,"aria-label":title,
        "aria-disabled":off?"true":"false",onClick:()=>{if(!off)click();},
      },{default:()=>child}),id);
    }
    function tools(){
      const full=continuous.value;
      const text=full?label("分段查看","Show pages"):label("连续全文","Plain text");
      const overview=label("按行分段","File pages");
      const caption=full ? label("全文","All") : (page.value+1)+" / "+(last.value+1);
      return h("div",{ref:pager,role:"group","aria-label":overview,"data-read-pages":"",onKeydown:navigate},[
        control("previous",label("上一段","Previous page"),glyph("back",14),()=>jump(page.value-1),full||page.value===0),
        h("span",{"aria-live":"polite","aria-atomic":"true"},caption),
        control("next",label("下一段","Next page"),glyph("arrow",14),()=>jump(page.value+1),full||page.value===last.value),
        control("continuous",text,text,()=>{continuous.value=!full;reset();}),
        control("close",label("收起正文","Collapse code"),label("收起","Fold"),()=>show(false)),
      ]);
    }
    function heading(m:CodePreview){
      const wrap=label(m.wrap?"关闭自动换行":"开启自动换行",m.wrap?"Disable word wrap":"Enable word wrap");
      const summary=rowSummary(source.value,en.value);
      return h("div",{class:"cv-head","data-range":source.value.partial?"true":undefined},[
        h("span",{class:"file-ic","aria-hidden":"true",style:{width:"14px",height:"14px"}},[
          h("svg",{viewBox:"0 0 "+m.box+" "+m.box,width:14,height:14,innerHTML:m.icon}),
        ]),
        tip(m.path,()=>h("span",{class:"cv-name","aria-label":m.path},m.name),"file"),
        tip(summary,()=>h("span",{class:"cv-meta"},summary),"meta"),
        h("div",{class:"md-code-actions"},[
          tip(wrap,()=>h("button",{type:"button",class:"md-code-action-btn",
            onClick:m.toggle,"aria-label":wrap,"aria-pressed":m.wrap},
            [glyph("wrap",14,m.wrap?wrapIcon:plainIcon)]),"wrap"),
        ]),
      ]);
    }
    function preview(total:number,start:number){
      if(paged.value)return continuous.value
        ? [h("pre",{class:"cv-continuous"},all.value)]
        : codeRows(middle.value,start);
      const initial=codeRows(first.value,start);
      if(total<=head+tail)return initial;
      const open=expanded.value;
      const hidden=total-head-tail;
      const labelText=open?label("共 "+total+" 行，已全部显示","Showing all "+total+" lines"):
        label("显示 前 12 行 + 后 4 行 / 共 "+total+" 行","First 12 + last 4 / "+total+" lines");
      const action=open?label("收起","Fold"):total>size*2?label("分段展开","Show pages"):
        label("展开中间 "+hidden+" 行","Show "+hidden+" more");
      const foldButton=h("button",{ref:fold,type:"button",class:"tc-clamp-fold",
        "aria-expanded":open,onClick:()=>show(!open)},[
        h("span",{class:"tc-clamp-fold-text"},labelText),
        h("span",{class:"tc-clamp-fold-act"},action),
      ]);
      return [...initial,foldButton,
        h(Transition,{name:"cv-reveal"},{default:()=>open ? h("div",{class:"cv-middle"},[
          h("div",{class:"cv-middle-rows"},codeRows(middle.value,start)),
        ]):null}),
        ...codeRows(end.value,start),
      ];
    }
    return ()=>{
      const m=props.model;
      const {start}=source.value;
      const total=count.value;
      const gutter=String(start+total).length+2+"ch";
      const copy=label("复制完整内容","Copy full content");
      return h(Fragment,null,[
        heading(m),
        paged.value && tools(),
        h("div",{class:["cv-body",m.wrap && "is-wrapped"],ref:body,style:{"--cv-gutter":gutter}},[
          h("div",{class:"tc-clamp"},[
            ...preview(total,start),
            total>head+tail && h("div",{class:"tc-clamp-foot"},[
              h(NButton,{size:"small",quaternary:true,onClick:()=>m.copy(en.value)},
                {default:()=>[glyph("copy",13,m.copyIcon),copy]}),
            ]),
          ]),
        ]),
      ]);
    };
  },
});
