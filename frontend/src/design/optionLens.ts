/**
 * 同一候选列表的非破坏性阅读层。不抢焦点、不向父组件提交，长文本按可视高度翻页。
 * 快捷键仅注册在当前候选的输入元素；窗口、其它输入框与工作树快捷键不受影响。
 */
import { defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, Teleport, watch } from "vue";

type Card={name:string;detail:string;count:string;style:Record<string,string>};

export const OptionLens=defineComponent({
  name:"OptionLens",
  props:{list:{type:String,required:true},index:{type:Number,required:true}},
  setup(props){
    const card=ref<Card>(),body=ref<HTMLElement>(),more=ref(false);
    const en=document.documentElement.dataset.lang==="en";
    let owner:HTMLElement|null=null,frame=0,ime=false;
    let changes:MutationObserver|undefined;
    const close=()=>{
      changes?.disconnect();changes=undefined;
      card.value=undefined;more.value=false;
    };
    function show(){
      const list=document.getElementById(props.list);
      const id=owner?.getAttribute("aria-activedescendant");
      const option=id&&document.getElementById(id);
      if(!list||!option||!list.contains(option)||!option.matches('[role=option][aria-selected=true]'))return false;
      const name=option.querySelector(".mention-option-copy strong,.cc-ext-name")?.textContent;
      if(!name)return false;
      const detail=option.querySelector(".mention-option-copy>span,.pop-item-inline-desc")?.textContent??"";
      const r=list.getBoundingClientRect();
      if(!r.width||!r.height)return false;
      const width=Math.min(r.width,innerWidth-28),height=Math.min(Math.max(r.height,160),innerHeight-28);
      const left=Math.max(14,Math.min(r.left,innerWidth-14-width));
      const top=Math.max(14,Math.min(r.top,innerHeight-14-height));
      card.value={
        name,detail,count:(option.ariaPosInSet??"")+" / "+(option.ariaSetSize??""),
        style:{left:left+"px",top:top+"px",width:width+"px",maxHeight:height+"px"},
      };
      // 迟到的筛选响应可能在同一个下标替换内容，不让上一项的说明覆盖新结果。
      changes=new MutationObserver(()=>{
        if(!option.isConnected||option.getAttribute("aria-selected")!=="true"||
           option.querySelector(".mention-option-copy strong,.cc-ext-name")?.textContent!==name||
           (option.querySelector(".mention-option-copy>span,.pop-item-inline-desc")?.textContent??"")!==detail)close();
      });
      changes.observe(list,{childList:true,subtree:true,characterData:true,attributeFilter:["aria-selected"]});
      void nextTick(()=>{
        const el=body.value;
        if(!el)return;
        const line=parseFloat(getComputedStyle(el).lineHeight)||24;
        if(el.scrollHeight-el.clientHeight>1){
          const rows=Math.max(1,Math.floor(el.getBoundingClientRect().height/line));
          el.style.maxHeight=(line*rows)+"px";
        }
        more.value=el.scrollHeight-el.clientHeight>1;
      });
      return true;
    }
    function turn(){
      const el=body.value;
      if(!el||!more.value){close();return;}
      // 每页留一行重叠；中英文混排、18px 字体和非常长的无空格路径都可读到底。
      const line=parseFloat(getComputedStyle(el).lineHeight)||24;
      el.scrollTop+=Math.max(line,Math.floor(el.clientHeight/line-1)*line);
      more.value=el.scrollTop+el.clientHeight<el.scrollHeight-1;
    }
    function key(e:KeyboardEvent){
      if(e.isComposing||e.keyCode===229||ime||e.defaultPrevented)return;
      if(e.key!=="F2"||e.altKey||e.metaKey||e.ctrlKey||e.shiftKey){if(card.value)close();return;}
      if(e.target!==owner||document.activeElement!==owner||owner?.getAttribute("aria-controls")!==props.list)return;
      if(!card.value&&!e.repeat){if(!show())return;}
      else if(!e.repeat)turn();
      e.preventDefault();
      e.stopPropagation();
    }
    function start(){ime=true;close();}
    function finish(){ime=false;}
    function attach(){
      owner=Array.from(document.querySelectorAll<HTMLElement>('textarea[aria-controls],input[role=combobox][aria-controls]'))
        .find(el=>el.getAttribute("aria-controls")===props.list)??null;
      if(!owner)return;
      owner.addEventListener("keydown",key);
      owner.addEventListener("compositionstart",start);
      owner.addEventListener("compositionend",finish);
      owner.addEventListener("input",close);
      owner.addEventListener("blur",close);
      window.addEventListener("resize",close);
    }
    onMounted(()=>{attach();if(!owner)frame=requestAnimationFrame(attach);});
    onBeforeUnmount(()=>{
      close();cancelAnimationFrame(frame);
      owner?.removeEventListener("keydown",key);
      owner?.removeEventListener("compositionstart",start);
      owner?.removeEventListener("compositionend",finish);
      owner?.removeEventListener("input",close);
      owner?.removeEventListener("blur",close);
      window.removeEventListener("resize",close);
    });
    watch(()=>props.index,close);
    return ()=>[
      h("span",{class:"wb-full-label-hint"},[h("kbd","F2"),en?"Full name":"全称"]),
      card.value&&h(Teleport,{to:"body"},[
        h("aside",{class:"wb-full-label",role:"status",style:card.value.style,
          onMousedown:(e:MouseEvent)=>e.preventDefault(),onClick:turn},[
          h("div",{class:"wb-full-label-key"},[
            h("span",card.value.count),h("span",[h("kbd","F2"),more.value?(en?"Next":"下一页"):(en?"Close":"收起")]),
          ]),
          h("div",{class:"wb-full-label-copy",ref:body},[
            h("strong",card.value.name),card.value.detail&&h("p",card.value.detail),
          ]),
        ]),
      ]),
    ];
  },
});
