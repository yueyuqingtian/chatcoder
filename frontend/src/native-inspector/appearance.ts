import {ref,watch} from "vue";
import {SECTION_LABEL,toolCardState,hydrateToolCardPrefs,saveToolCardForm,saveToolCardSection} from "../../../client/src/store/toolCard.vanilla";
import {APPEARANCE_DEFAULTS,FONT_RANGE,normalizeAppearance} from "../../../client/src/store/appearance";
import {isFontInstalled,revalidateFonts} from "../../../client/src/utils/fontProbe";
import type {AppearanceHost,Appearance} from "../core/appearance";
import type {NativeScope} from "../native/scope";
import {getAppearanceHostPort} from "../ports/hostPort";
import {PREF,WORLD,world,prefs,UI_FONT_OPTIONS,apply,readPrefs} from "./appearanceBoot";
const restart=ref(false);
let glassRequest=0;
function update(scope:NativeScope,patch:Partial<Appearance>){
  const p={...prefs.value,...patch};Object.assign(p,normalizeAppearance(p));
  prefs.value=p;
  apply(p);
  if(patch.globalFontSize!==undefined)window.dispatchEvent(new Event("chatcoder:font-size"));
  try{localStorage.setItem(PREF,JSON.stringify({...readPrefs(),...p}));}
  catch{scope.notify("当前偏好仅在本次窗口生效");}
  const appearancePort=getAppearanceHostPort();
  if(patch.glassmorphism!==undefined&&appearancePort.canSetGlassMode){
    const id=++glassRequest;
    void appearancePort.setGlassMode(p.glassmorphism).then(res=>{
      if(id!==glassRequest)return;
      const r=(res||{}) as {ok?:boolean;needRestart?:boolean};
      const root=document.documentElement;
      if(p.glassmorphism&&r.ok===false)root.dataset.glassDegraded="1";
      else delete root.dataset.glassDegraded;
      restart.value=r.needRestart===true;
      if(restart.value)root.dataset.glassRestart="1";
      else delete root.dataset.glassRestart;
    }).catch(()=>{if(id===glassRequest)scope.notify("窗口材质未保存");});
  }
}
export function makeHost(scope:NativeScope,mount:AppearanceHost["mount"],wink:()=>void):AppearanceHost{
  return {
    mount,
    read(){
      const {defaultForm:form,sectionDefaults:sections,sync}=toolCardState.getState();
      return {...prefs.value,theme:scope.theme!=="system"?scope.theme:document.documentElement.dataset.theme==="dark"?"dark":"light",
        world:world.value,form,sections,sync,glassNeedRestart:restart.value};
    },
    bind(cb){
      const subs=[watch([prefs,world,restart,()=>scope.theme],()=>cb(),{flush:"sync"}),
        toolCardState.subscribe((a,b)=>{if(a.defaultForm!==b.defaultForm||a.sectionDefaults!==b.sectionDefaults||a.sync!==b.sync)cb();})];
      hydrateToolCardPrefs();
      return ()=>subs.forEach(stop=>stop());
    },
    fonts() {
      revalidateFonts();
      return Object.entries(UI_FONT_OPTIONS).map(([value, data]) => {
        const disabled = value === "yahei" && !data.bundled && !isFontInstalled("Microsoft YaHei UI");
        return { value, label: data.label + (disabled ? "（未安装）" : ""), desc: data.desc, disabled };
      });
    },

    prefs:patch=>update(scope,patch),mode:mode=>scope.setTheme(mode),
    choose(value){
      world.value=value;document.documentElement.dataset.world=value;
      try{localStorage.setItem(WORLD,value);}catch{scope.notify("主题仅在本次窗口生效");}
      wink();
    },
    defaults:APPEARANCE_DEFAULTS,fontRange:FONT_RANGE,sectionLabel:SECTION_LABEL,
    form:saveToolCardForm,toggle:saveToolCardSection,retry:hydrateToolCardPrefs,
  };
}
