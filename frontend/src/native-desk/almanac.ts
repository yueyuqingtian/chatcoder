import {h,computed,ref,shallowRef,onMounted,onBeforeUnmount,Teleport,defineComponent} from "vue";
import {api} from "../../../client/src/api/client";
import {parseUtc} from "../../../client/src/utils/time";
import {addDays,fmtTokens,toISO} from "../../../client/src/components/settings/usage/chartUtils";
import {isBusy,subscribe} from "../../../client/src/perf/bus";
import {HomeActivity,type ActivityMetric} from "../plugins/homeActivity";
import {HomeTextureView} from "../plugins/homeTexture";
import {heatAxis} from "../design/heatAxis";
import {worlds,type World} from "../core/appearance";
import {deskPage} from "./contract";

function calendar(){
  const today=new Date();today.setHours(0,0,0,0);
  const now=toISO(today);
  const monday=addDays(today,-((today.getDay()+6)%7)-52*7);
  const cells=Array.from({length:371},(_,i)=>{
    const day=addDays(monday,i),key=toISO(day);
    return {key,timestamp:day.getTime(),future:key>now};
  });
  return {cells,...heatAxis(cells),today};
}
export function useSurface(){
  const root=document.documentElement;
  const world=ref<World>("graphite"),theme=ref<"light"|"dark">("light");
  function update(){
    const data=root.dataset;
    world.value=worlds.find(([k])=>k===data.world)?.[0]||"graphite";
    theme.value=data.theme==="dark"?"dark":"light";
  }
  update();
  const observer=new MutationObserver(update);
  onMounted(()=>observer.observe(root,{attributeFilter:["data-world","data-theme"]}));
  onBeforeUnmount(()=>observer.disconnect());
  return computed(()=>({world:world.value,theme:theme.value,busy:isBusy,subscribe}));
}
export const NativeTexture=defineComponent({
  setup(){
    const surface=useSurface();
    return ()=>h(HomeTextureView,{surface:surface.value});
  },
});
export const NativeActivity=deskPage("NativeHomeActivity",s=>{
  const metric=ref<ActivityMetric>("tokens"),tokens=shallowRef<Map<string,number>>(),failed=ref(false);
  const tip=shallowRef<{text:string;x:number;y:number}>();
  const grid=calendar();
  let request:AbortController|undefined;
  async function load(){
    request?.abort();tokens.value=undefined;failed.value=false;
    const signal=(request=new AbortController()).signal;
    try{
      const {daily_all}=await api.getHomeActivity(signal);
      if(signal.aborted)return;
      if(!Array.isArray(daily_all))throw Error();
      const result=new Map<string,number>();
      for(const day of daily_all){
        if(typeof day?.date==="string"&&Number.isFinite(day.tokens))result.set(day.date,day.tokens);
      }
      tokens.value=result;
    }catch{if(!signal.aborted)failed.value=true;}
  }
  onMounted(load);
  onBeforeUnmount(()=>request?.abort());
  const sessions=computed(()=>{
    const dates=new Map<string,number>();
    for(const row of s.sessions){
      const stamp=parseUtc(row.created_at)||parseUtc(row.last_activity_at);
      if(!stamp)continue;
      const date=toISO(new Date(stamp));dates.set(date,(dates.get(date)||0)+1);
    }
    return dates;
  });
  const close=()=>{tip.value=undefined;};
  const view=computed(()=>{
    const en=s.language==="en",chat=metric.value==="sessions",series=chat?sessions.value:tokens.value;
    const error=!chat&&failed.value;
    let sum=0,days=0,streak=0;
    const data=grid.cells.map(({timestamp,key,future})=>{
      const value=future?null:series?.get(key)??0;
      if(value){sum+=value;days++;}
      return {timestamp,value};
    });
    let cursor=grid.today;
    if(!series?.get(toISO(cursor)))cursor=addDays(cursor,-1);
    while(series?.get(toISO(cursor))&&streak<400){streak++;cursor=addDays(cursor,-1);}
    const format=(n:number)=>chat?n.toLocaleString()+(en?(n===1?" session":" sessions"):" 个会话"):fmtTokens(n)+" tokens";
    const caption=!series?(error?"":en?"Loading activity…":"正在加载活动…"):
      (en?days+(days===1?" active day":" active days"):"活跃 "+days+" 天")+
      (streak?(en?" · "+streak+"-day streak":" · 连续 "+streak+" 天"):"");
    const status=error?"error":!series?"loading":days?"ready":"empty";
    return {
      en,metric:metric.value,status:status as "error"|"loading"|"empty"|"ready",summary:series?format(sum):"",caption,data,
      align:grid.align,months:grid.months,calendar:"M3 5h18v16H3ZM3 10h18M8 3v4m8-4v4",
      select:(v:ActivityMetric)=>{close();metric.value=v;},retry:()=>void load(),close,
      onOver(event:PointerEvent){
        const cell=event.target instanceof Element?event.target.closest("td"):null,row=cell?.parentElement;
        if(!series||event.pointerType==="touch"||!cell||!(row instanceof HTMLTableRowElement))return close();
        const day=data[cell.cellIndex*7+row.sectionRowIndex];
        if(day?.value==null)return close();
        const rect=cell.getBoundingClientRect(),x=rect.left+rect.width/2;
        tip.value={text:toISO(new Date(day.timestamp))+" · "+format(day.value),
          x:Math.max(110,Math.min(x,innerWidth-110)),y:Math.max(4,rect.top-38)};
      },
    };
  });
  return ()=>[
    h(HomeActivity,{view:view.value}),
    tip.value&&h(Teleport,{to:"body"},[h("div",{class:"desk-day",role:"tooltip",style:{
      left:tip.value.x+"px",top:tip.value.y+"px",
    }},tip.value.text)]),
  ];
});
