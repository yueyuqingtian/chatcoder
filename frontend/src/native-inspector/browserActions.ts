import {hitScript,parseHit} from "./browserHit";
import {ref,shallowRef,watch,onBeforeUnmount} from "vue";
import {getFrame} from "../../../client/src/browserAgent/frames";
import {isBrowserHttpUrl} from "../../../client/src/components/panel/browserLibrary.vanilla";
import type {BrowserTabState} from "../../../client/src/store/browser.vanilla";
import {getBrowserHostPort} from "../ports/hostPort";
import {safeVisit} from "./browserBridge";
import type {BrowserRefKind,NativeScope} from "../native/scope";

export type BrowserRefDraftPayload={
  kind:BrowserRefKind;
  selector?:string;
  text?:string;
  note?:string;
  pins?:Array<{x:number;y:number}>;
  file?:File;
  thumbUrl?:string;
};

function drawElementPins(dataUrl:string,pins:Array<{x:number;y:number}>):Promise<{file:File;thumbUrl:string}|undefined>{
  return new Promise(resolve=>{
    const img=new Image();
    img.onload=()=>{
      try{
        const c=document.createElement("canvas");
        c.width=img.naturalWidth;c.height=img.naturalHeight;
        const ctx=c.getContext("2d");
        if(!ctx)return resolve(undefined);
        ctx.drawImage(img,0,0);
        const r=Math.max(12,Math.min(20,Math.round(Math.min(c.width,c.height)*0.022)));
        for(let i=0;i<pins.length;i++){
          const cx=Math.max(r+2,Math.min(c.width-r-2,pins[i].x*c.width));
          const cy=Math.max(r+2,Math.min(c.height-r-2,pins[i].y*c.height));
          ctx.beginPath();ctx.arc(cx,cy,r,0,Math.PI*2);
          ctx.fillStyle="#3478f6";ctx.fill();
          ctx.lineWidth=Math.max(2,r*0.16);ctx.strokeStyle="#ffffff";ctx.stroke();
          ctx.fillStyle="#ffffff";ctx.font=`700 ${Math.round(r*1.05)}px system-ui, sans-serif`;
          ctx.textAlign="center";ctx.textBaseline="middle";ctx.fillText(String(i+1),cx,cy+0.5);
        }
        const thumbUrl=c.toDataURL("image/png");
        c.toBlob(blob=>{
          if(!blob)return resolve(undefined);
          resolve({file:new File([blob],`网页标注-${Date.now()}.png`,{type:"image/png"}),thumbUrl});
        },"image/png",0.92);
      }catch{resolve(undefined);}
    };
    img.onerror=()=>resolve(undefined);
    img.src=dataUrl;
  });
}

function safeContextUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.protocol === "file:") return url.pathname;
    return isBrowserHttpUrl(value) ? url.origin + url.pathname : "about:blank";
  } catch { return "about:blank"; }
}

function redactDiagnostic(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => safeContextUrl(url))
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|api[_-]?key|access[_-]?token)\s*["']?\s*[:=][^\n\r]*/gi, "[敏感字段已隐藏]")
    .replace(/\b(?:bearer|basic)\s+[^\s"'<>]+/gi, "[凭据已隐藏]");
}


type Action="composer"|"viewport"|"full"|"region"|"element"|"multi"|"analyse"|"diagnose";
export type Shot={image:string;mode:Action;url:string;note:string};
export function browserActions(session:string,scope:NativeScope,tab:()=>BrowserTabState,visible:()=>boolean){
  const shot=shallowRef<Shot>(),busy=ref(false);
  const selecting=ref<"element"|"multi">();
  let epoch=0;
  function binding(){
    const current=getFrame(session,tab().id);
    return {frame:current,seq:current?.navSeq,wc:current?.wcId,owner:scope.sessionId};
  }
  let pinned:ReturnType<typeof binding>|undefined;
  let lastProtectedCheck:{token:number;wc:number;seq:number|undefined;at:number;ok:boolean}|undefined;
  async function valid(token:number,allowCache=false){
    const current=binding(),b=pinned;
    const matches=()=>!!b&&token===epoch&&visible()&&b.owner===scope.sessionId&&!!b.owner&&
      b.frame===getFrame(session,tab().id)&&b.frame?.ready&&!b.frame.loading&&b.seq===b.frame.navSeq&&
      b.wc===b.frame.wcId&&!tab().loginProtected&&safeVisit(tab().url);
    if(!matches()||!current.wc)return false;
    if(allowCache&&lastProtectedCheck&&lastProtectedCheck.token===token&&lastProtectedCheck.wc===current.wc&&
      lastProtectedCheck.seq===current.seq&&lastProtectedCheck.ok&&Date.now()-lastProtectedCheck.at<1500){
      return true;
    }
    const result=await getBrowserHostPort().exec?.(current.wc,"loginProtected");
    const ok=!!(result?.ok&&result.result?.protected===false&&matches());
    lastProtectedCheck={token,wc:current.wc,seq:current.seq,at:Date.now(),ok};
    return ok;
  }
  async function probe(x:number,y:number){
    const token=epoch,frame=pinned?.frame;
    try{
      if(!selecting.value||!frame||!await valid(token,true))return;
      const hit=await frame.el.executeJavaScript(hitScript(x,y));
      if(await valid(token,true))return parseHit(hit,redactDiagnostic);
    }catch{return;}
  }
  async function captureViewportDataUrl(wc:number){
    const exec=getBrowserHostPort().exec;
    if(!exec)return undefined;
    const res=await exec(wc,"capture",{max_side:2560,quality:90,full_page:false,user_interface:true});
    const d=res?.result;
    if(!res?.ok||!d?.base64||!/^image\/(jpeg|png|webp)$/.test(d.mime||"image/jpeg"))return undefined;
    return {mime:d.mime||"image/jpeg",base64:d.base64,dataUrl:`data:${d.mime||"image/jpeg"};base64,${d.base64}`};
  }
  async function attachRef(payload:BrowserRefDraftPayload):Promise<boolean>{
    const token=epoch;
    try{
      if(!await valid(token)||!scope.sessionId||payload.file&&payload.file.size>5*1024*1024)return false;
      let file=payload.file,thumbUrl=payload.thumbUrl;
      const wc=pinned?.wc??binding().wc;
      if(!file&&wc){
        const shotData=await captureViewportDataUrl(wc);
        if(shotData&&await valid(token)){
          if(payload.pins?.length){
            const painted=await drawElementPins(shotData.dataUrl,payload.pins);
            if(painted){file=painted.file;thumbUrl=painted.thumbUrl;}
          }else{
            const raw=atob(shotData.base64);
            const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
            file=new File([bytes],`网页标注-${Date.now()}.${shotData.mime.slice(6)}`,{type:shotData.mime});
            thumbUrl=shotData.dataUrl;
          }
        }
      }
      if(!thumbUrl&&file){
        thumbUrl=await new Promise<string|undefined>(res=>{
          const r=new FileReader();
          r.onload=()=>res(typeof r.result==="string"?r.result:undefined);
          r.onerror=()=>res(undefined);
          r.readAsDataURL(file!);
        });
      }
      const url=safeContextUrl(tab().url);
      const pageTitle=(tab().title||"").trim()||url;
      if(scope.addBrowserRef){
        const added=scope.addBrowserRef(scope.sessionId,{
          id:`bref-${Date.now()}-${Math.random().toString(36).slice(2,7)}`,
          kind:payload.kind,pageTitle,url,
          selector:payload.selector,text:payload.text,note:payload.note,thumbUrl,file,
        });
        if(added)scope.notify("已添加网页标注，点击输入框标签可预览");
        return added;
      }
      const fallbackText=[`网页标注 · ${pageTitle}`,url,payload.text,payload.note].filter(Boolean).join("\n");
      return attach(fallbackText,file);
    }catch{return false;}
  }
  async function attach(text:string,file?:File):Promise<boolean>{
    const token=epoch;
    try{
      if(!await valid(token)||!scope.sessionId||file&&file.size>5*1024*1024)return false;
      if(scope.addBrowserRef&&file){
        return attachRef({kind:"screenshot",text,file});
      }
      const annotFile=file??new File([text],`网页标注-${Date.now()}.txt`,{type:"text/plain;charset=utf-8"});
      const added=scope.stageScreenshot?.(scope.sessionId,annotFile,file?text:undefined)||scope.addQuote?.(text);
      if(added)scope.notify("已作为附件标签添加到对话输入框");
      return !!added;
    }catch{return false;}
  }
  function toggle(mode:"element"|"multi"){
    const old=selecting.value;
    reset();
    if(mode===old||!visible()||tab().loginProtected||!safeVisit(tab().url))return;
    const next=binding();
    if(!next.frame?.ready||next.frame.loading||!next.wc){
      scope.notify("请等待网页加载完成后再标注。");
      return;
    }
    pinned=next;
    selecting.value=mode;
  }
  function reset(){epoch++;pinned=undefined;lastProtectedCheck=undefined;selecting.value=undefined;shot.value=undefined;busy.value=false;}
  // plan-flow22-1 刷新后地址可能不变，旧选框和说明不能附到新文档。
  watch([()=>tab()?.id,()=>tab()?.url,()=>tab()?.loginProtected,()=>scope.sessionId,visible],reset,{flush:"sync"});
  watch(()=>tab()?.loading,loading=>{if(loading)reset();},{flush:"sync"});
  onBeforeUnmount(reset);
  // plan-ui05-1 网页导航、所属会话或登录保护任一变化均丢弃旧结果。
  async function run(mode:Action){
    if(busy.value||!visible())return;
    if(selecting.value)reset();
    const {id,url}=tab(),frame=getFrame(session,id),seq=frame?.navSeq,wc=frame?.wcId;
    const exec=getBrowserHostPort().exec;
    if(!exec||!wc||!frame?.ready||!safeVisit(url)||tab().loginProtected){
      scope.notify("当前网页尚未就绪或属于受保护页面。");return;
    }
    const token=++epoch,owner=scope.sessionId;
    busy.value=true;
    const check=async()=>{
      if(token!==epoch)throw Error();
      const r=await exec(wc,"loginProtected");
      if(!r?.ok||r.result?.protected!==false||token!==epoch||!visible()||owner!==scope.sessionId||frame!==getFrame(session,id)||
        frame.navSeq!==seq||frame.loading||frame.wcId!==wc||tab().url!==url||tab().loginProtected)throw Error();
    };
    try{
      await check();
      if(mode==="analyse"||mode==="diagnose"){
        let text="";
        if(mode==="analyse"){
          const summary=await frame.el.executeJavaScript(`(document.querySelector('main, article, [role=main]')||document.body)?.innerText.slice(0,5500)||''`);
          if(typeof summary!=="string"||!summary.trim())throw Error();
          text="请分析当前页面。\n\n页面正文\n"+redactDiagnostic(summary.slice(0,5500));
        }else{
          const errors=frame.console.filter(e=>e.navSeq===seq&&/error/i.test(e.level)).slice(-10);
          const net=await exec(wc,"diagnosticNetwork");
          const failures:{method:string;url:string;status:string|number}[]=net.result?.entries??[];
          text=["请诊断当前页面的报错。",errors.length?"控制台错误\n"+errors.map(e=>redactDiagnostic(e.text).slice(0,420)).join("\n"):"当前页面没有记录到控制台错误。",
            failures.length?"失败的网络请求\n"+failures.map(e=>e.method+" "+safeContextUrl(e.url)+" ("+e.status+")").join("\n"):
              net.result?.available?"没有记录到失败的网络请求。":"网络诊断通道不可用。"].join("\n\n");
        }
        await check();
        if(owner&&scope.addBrowserRef){
          const shotData=await captureViewportDataUrl(wc).catch(()=>undefined);
          let file:File|undefined,thumbUrl:string|undefined;
          if(shotData&&shotData.base64.length<=7*1024*1024){
            const raw=atob(shotData.base64);
            const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
            file=new File([bytes],`网页标注-${Date.now()}.${shotData.mime.slice(6)}`,{type:shotData.mime});
            thumbUrl=shotData.dataUrl;
          }
          const safeUrl=safeContextUrl(url);
          const added=scope.addBrowserRef(owner,{
            id:`bref-${Date.now()}-${Math.random().toString(36).slice(2,7)}`,
            kind:mode==="analyse"?"page":"diagnostic",
            pageTitle:(tab().title||"").trim()||safeUrl,
            url:safeUrl,text,thumbUrl,file,
          });
          if(added){scope.notify("已添加网页标注，点击输入框标签可预览");return;}
        }
        if(!scope.addQuote?.(text+"\n"+safeContextUrl(url)))scope.notify("请先打开对话。");
        return;
      }
      const full=mode==="full";
      const result=await exec(wc,"capture",{max_side:full?4096:2560,quality:90,full_page:full,user_interface:true});
      await check();
      const data=result.result;
      if(!result.ok||!data?.base64||!/^image\/(jpeg|png|webp)$/.test(data.mime||"image/jpeg"))throw Error();
      if(mode==="composer"){
        if(!owner||scope.sessionId!==owner || !scope.profile?.imageUploads || !scope.stageScreenshot)return;
        if(data.base64.length>7*1024*1024){scope.notify("截图过大，请缩小网页后重试。");return;}
        const mime=data.mime||"image/jpeg";
        const raw=atob(data.base64);
        const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
        const file=new File([bytes],"网页截图-"+Date.now()+"."+mime.slice(6),{type:mime});
        if(scope.stageScreenshot(owner,file))scope.notify("截图已加入当前对话草稿。");
        return;
      }
      if(full&&data.mode!=="full")scope.notify("整页截图不可用，已打开视口截图。");
      pinned=binding();
      shot.value={mode,url:safeContextUrl(url),image:"data:"+(data.mime||"image/jpeg")+";base64,"+data.base64,note:""};
    }catch{if(token===epoch)scope.notify("网页已切换、受登录保护或暂时不可读。");}
    finally{if(token===epoch)busy.value=false;}
  }
  return {shot,run,probe,attach,attachRef,reset,busy,selecting,toggle,page:()=>safeContextUrl(tab().url)};
}
