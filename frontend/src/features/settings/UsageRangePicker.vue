<script setup lang="ts">
/** 使用统计的单锚点日历。当前面板只持有未提交的首日；选完次日才通知统计数据源。 */
import {computed,nextTick,onBeforeUnmount,ref,watch} from "vue";
import {NPopover} from "naive-ui";
import {iso,shift,type RangeMode} from "../../core/usage";
const props=defineProps<{mode:RangeMode;range:[number,number]|null;disabled?:boolean;en:boolean}>();
const emit=defineEmits<{apply:[mode:RangeMode,range:[number,number]|null]}>();
const modes:RangeMode[]=["today","7","30","month","custom"];
const names=computed(()=>props.en?["Today","7 days","30 days","This month","Custom"]:["今天","7 天","30 天","本月","自定义"]);
const weekdays=computed(()=>props.en?["M","T","W","T","F","S","S"]:["一","二","三","四","五","六","日"]);
const title=computed(()=>props.en?"Select a date range":"选择日期范围");
const trigger=ref<HTMLButtonElement>(),popup=ref<HTMLElement>(),open=ref(false),now=ref(new Date());
const month=ref(new Date(now.value.getFullYear(),now.value.getMonth(),1,12));
const first=ref<string>(),hover=ref<string>();
const today=computed(()=>iso(now.value));
const period=computed<[string,string]|undefined>(()=>{
  const n=now.value,t=today.value;
  if(props.mode==="custom")return props.range?[iso(new Date(props.range[0])),iso(new Date(props.range[1]))]:undefined;
  if(props.mode==="month")return [iso(new Date(n.getFullYear(),n.getMonth(),1,12)),t];
  return [iso(shift(n,props.mode==="today"?0:1-Number(props.mode))),t];
});
const label=computed(()=>{const r=period.value;return !r?title.value:r[0]===r[1]?r[0]:r[0]+" ~ "+r[1]});
const highlight=computed(()=>first.value?([first.value,hover.value||first.value].sort()):period.value);
const days=computed(()=>{const d=month.value,y=d.getFullYear(),m=d.getMonth();
  const a:Array<string|null>=Array((new Date(y,m,1,12).getDay()+6)%7).fill(null);
  for(let k=1,last=new Date(y,m+1,0,12).getDate();k<=last;k++)a.push(iso(new Date(y,m,k,12)));
  while(a.length%7)a.push(null);return a;
});
function openPopup(v:boolean){open.value=!!v&&!props.disabled;if(open.value)now.value=new Date();}
function escape(e:KeyboardEvent){if(e.key==="Escape"&&!e.isComposing&&open.value){e.preventDefault();e.stopPropagation();dismiss(true);}}
function dismiss(back=false){open.value=false;if(back)void nextTick(()=>trigger.value?.isConnected&&trigger.value.focus({preventScroll:true}));}
watch(open,v=>{if(v)document.addEventListener("keydown",escape,true);else{document.removeEventListener("keydown",escape,true);first.value=hover.value=undefined;}});
onBeforeUnmount(()=>document.removeEventListener("keydown",escape,true));
watch(()=>props.disabled,v=>{if(v&&open.value)dismiss();});
function pickMode(m:RangeMode){if(m==="custom"){first.value=hover.value=undefined;return;}dismiss(true);emit("apply",m,null);}
function move(n:number){month.value=new Date(month.value.getFullYear(),month.value.getMonth()+n,1,12);}
function stamp(d:string){const [y,m,k]=d.split("-").map(Number);return new Date(y,m-1,k,12).getTime();}
function pickDay(d:string){if(d>today.value)return;if(!first.value){first.value=d;hover.value=d;return;}
  const [a,b]=[first.value,d].sort();dismiss(true);emit("apply","custom",[stamp(a),stamp(b)]);
}
function keyOpen(e:KeyboardEvent){if(e.key==="ArrowDown"){e.preventDefault();openPopup(true);void nextTick(()=>popup.value?.querySelector<HTMLButtonElement>("button")?.focus());}}
</script>
<template>
  <div class="usage-drp">
    <NPopover trigger="click" :show="open" raw :show-arrow="false" :to="false" placement="bottom-start" :overlap="false"
      :disabled="disabled" :scrollable="false" @update:show="openPopup">
      <template #trigger><button ref="trigger" class="btn btn-ghost btn-sm usage-drp-trigger" type="button"
        aria-haspopup="dialog" :aria-expanded="open" :disabled="disabled" @keydown="keyOpen">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v5m10-5v5M3 11h18"/></svg>
        <span v-if="mode!=='custom'" class="usage-drp-preset">{{names[modes.indexOf(mode)]}}</span>
        <span class="usage-drp-range">{{label}}</span>
      </button></template>
      <section ref="popup" class="usage-drp-pop" role="dialog" :aria-label="title">
        <div class="usage-drp-chips"><button v-for="(m,i) in modes" :key="m" type="button" class="usage-drp-chip"
          :class="{active:mode===m&&!first}" :aria-pressed="mode===m&&!first" @click="pickMode(m)">{{names[i]}}</button></div>
        <div class="usage-drp-head">
          <button class="btn btn-ghost btn-sm usage-drp-nav" type="button" :aria-label="en?'Previous month':'上个月'" @click="move(-1)">‹</button>
          <span class="usage-drp-month">{{en?month.toLocaleString('en-US',{month:'long',year:'numeric'}):month.getFullYear()+' 年 '+(month.getMonth()+1)+' 月'}}</span>
          <button class="btn btn-ghost btn-sm usage-drp-nav" type="button" :aria-label="en?'Next month':'下个月'" @click="move(1)">›</button>
        </div>
        <div class="usage-drp-grid" @mouseleave="hover=undefined">
          <span v-for="(w,i) in weekdays" :key="'w'+i" class="usage-drp-wd">{{w}}</span>
          <template v-for="(d,i) in days" :key="d||'pad'+i"><span v-if="!d" aria-hidden="true"/>
            <button v-else type="button" class="usage-drp-day" :class="{in:highlight&&d>=highlight[0]&&d<=highlight[1],edge:highlight?.includes(d),today:d===today}"
              :aria-label="d" :disabled="d>today" @mouseenter="hover=d" @focus="hover=d" @click="pickDay(d)">{{Number(d.slice(8))}}</button>
          </template>
        </div>
        <div class="usage-drp-hint" role="status">{{first?(en?'Start '+first+'; select the end date':'起始 '+first+'，请选择结束日期'):(en?'Select two dates for a custom range':'点选两个日期设定自定义区间')}}</div>
      </section>
    </NPopover>
  </div>
</template>

<style scoped>
.usage-drp { position: relative; }
.usage-drp-trigger { gap: 6px; font-variant-numeric: tabular-nums; }
.usage-drp-preset { font-weight: 600; color: var(--text-1); }
.usage-drp-range { color: var(--text-3); }
.usage-drp-pop {
  position: absolute; top: calc(100% + 6px); left: 0; z-index: 50; width: 288px; padding: 12px;
  background: var(--color-popover); border: 1px solid var(--border-light); border-radius: var(--r-pop);
  box-shadow: var(--shadow-pop);
  transform-origin: top left; animation: usage-drp-in var(--dur-3) var(--spring-soft) both;
}
@keyframes usage-drp-in { from { opacity: 0; transform: translateY(-4px) scale(0.97); } to { opacity: 1; transform: none; } }
.usage-drp-chips { display: flex; flex-wrap: wrap; gap: 6px; padding-bottom: 10px; margin-bottom: 8px; border-bottom: 1px solid var(--border-light); }
.usage-drp-chip {
  height: 26px; padding: 0 10px; border-radius: 999px; font-size: 12px; cursor: pointer;
  background: var(--bg-panel); color: var(--text-2); border: 1px solid transparent;
  transition: background var(--dur-fast) var(--ease-standard), color var(--dur-fast) var(--ease-standard);
}
.usage-drp-chip:hover { color: var(--text-1); border-color: var(--border-light); }
.usage-drp-chip.active { background: var(--accent-soft); color: var(--accent); font-weight: 600; }
.usage-drp-head { display: flex; align-items: center; justify-content: space-between; gap: 4px; margin-bottom: 6px; }
.usage-drp-month { font-size: 13px; font-weight: 600; color: var(--text-1); font-variant-numeric: tabular-nums; }
.usage-drp-nav { padding: 0; width: var(--ctl-h-sm, 28px); justify-content: center; }
.usage-drp-grid { display: grid; grid-template-columns: repeat(7, 1fr); row-gap: 2px; }
.usage-drp-wd { text-align: center; font-size: 11px; color: var(--text-3); padding: 4px 0; }
.usage-drp-day {
  position: relative; height: 32px; border: 0; background: transparent; cursor: pointer;
  font-size: 12.5px; color: var(--text-1); font-variant-numeric: tabular-nums; border-radius: var(--r-md);
  transition: background var(--dur-fast) var(--ease-standard), color var(--dur-fast) var(--ease-standard);
}
.usage-drp-day:hover:not(:disabled) { background: var(--color-selected); }
.usage-drp-day:disabled { color: var(--text-3); opacity: 0.4; cursor: default; }
.usage-drp-day.in { background: var(--accent-soft); border-radius: 0; }

.usage-drp-day.edge { background: var(--accent); color: var(--accent-contrast, #fff); border-radius: var(--r-md); font-weight: 600; }
.usage-drp-day.today::after {
  content: ""; position: absolute; left: 50%; bottom: 4px; width: 4px; height: 4px; margin-left: -2px;
  border-radius: 999px; background: var(--accent);
}
.usage-drp-day.edge.today::after { background: #fff; }
.usage-drp-hint { margin-top: 8px; font-size: 11.5px; color: var(--text-3); text-align: center; }
.usage-drp-pop {position:relative;inset:auto;box-sizing:border-box;max-width:min(288px,calc(100vw - 24px));margin:0;}
.usage-drp-trigger {display:inline-flex;align-items:center;white-space:nowrap;height:28px;border:1px solid var(--border-light);border-radius:var(--r-md);background:transparent;color:var(--text-1);padding:0 10px;}
.usage-drp-nav {font-size:19px;line-height:1;}
.usage-drp-pop button:focus-visible,.usage-drp-trigger:focus-visible {outline:2px solid var(--accent);outline-offset:1px;}
@media(prefers-reduced-motion:reduce){.usage-drp-pop{animation:none;}.usage-drp-day,.usage-drp-chip{transition:none;}}
</style>