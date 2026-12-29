import type {InstalledPet,PetPref,PetsDirInfo} from "../../../client/src/pet/petApi";
import type {PetsState} from "../../../client/src/store/pets.vanilla";
import {PreferenceQueue} from "../core/pets";
import type {PetHost} from "../plugins/pets";

import type {PetBridge} from "../ports/hostPort";
const unknown="未能确认桌宠操作，请核对本机清单后再试。";
const validPref=(value:PetPref|undefined):value is PetPref=>!!value&&typeof value.enabled==="boolean"&&typeof value.slug==="string";
const validDir=(value:PetsDirInfo|undefined):value is PetsDirInfo=>!!value&&typeof value.dir==="string"&&!!value.dir.trim()&&typeof value.custom==="boolean";
const path=(dir:string)=>dir.trim().replaceAll("\\","/").replace(/\/+$/,"").toLowerCase();
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0;
function validList(list:InstalledPet[]|undefined):list is InstalledPet[]{
  return Array.isArray(list)&&list.every(v=>v&&typeof v.slug==="string"&&v.slug.trim())&&new Set(list.map(v=>v.slug)).size===list.length;
}


type Publish=(value:PetPref|null,error?:unknown)=>void;
function sharedWindow(){
  const group={
    publish:new Set<Publish>(),current:null as PetPref|null,writes:0,
    pending:undefined as {done:Promise<void>;slug:string}|undefined,
    queue:new PreferenceQueue<PetPref>((value,error)=>{
      group.current=value;
      for(const send of group.publish)send(value,error);
    }),
  };
  return group;
}
const windows=new WeakMap<PetBridge,ReturnType<typeof sharedWindow>>();
function windowFor(api?:PetBridge){
  const data=(api&&windows.get(api))||sharedWindow();
  if(api)windows.set(api,data);
  return data;
}

/** plan-20261217-dot-b2v：目录、偏好、本机清单和图库分别定代，离页不允许迟到的读取再启动安装或自动选中。 */
export function makePetHost(api:PetBridge|undefined,signal:AbortSignal):PetHost{
  const listeners=new Set<(s:PetsState)=>void>();
  let directory=0,installed=0,gallery=0,init=0,changed=0;
  function set(patch:Partial<PetsState>){
    if(signal.aborted)return;
    state={...state,...patch};
    for(const fn of listeners)fn(state);
  }
  signal.addEventListener("abort",()=>listeners.clear(),{once:true});
  // 设置路由重入只换订阅，不能为同一窗口新开并发写队列。
  const shared=windowFor(api),prefs=shared.queue;
  const publish:Publish=(pref,error)=>{
    set(error?{pref,actionError:"桌宠偏好保存未确认，请重新打开设置核对。"}:{pref});
  };
  if(!signal.aborted)shared.publish.add(publish);
  signal.addEventListener("abort",()=>shared.publish.delete(publish),{once:true});
  function acquire(slug:string){
    let resolve!:()=>void;
    const done=new Promise<void>(finish=>{resolve=finish;});
    shared.pending={done,slug};
    set({busySlug:slug,actionError:null});
    return ()=>{
      if(shared.pending?.done===done)shared.pending=undefined;
      set({busySlug:null});resolve();
    };
  }
  async function readInstalled(){
    if(signal.aborted)return;
    const id=++installed;
    set({installedLoading:true});
    try{
      const list=await api?.petListInstalled?.();
      if(signal.aborted||id!==installed)return;
      if(!validList(list))throw Error();
      const local=new Set(list.map(item=>item.slug));
      changed++;
      set({installed:list,installedLoading:false,gallery:state.gallery.map(p=>({...p,installed:local.has(p.slug)}))});
      return list;
    }catch{
      if(id===installed)set({installedLoading:false,actionError:"本机宠物清单读取失败，请重新打开设置核对。"});
    }
  }
  async function readDirectory(open:boolean){
    if(signal.aborted)return;
    const id=++directory;
    try{
      const info=open?await api?.petOpenDir?.():await api?.petGetDir?.();
      if(id!==directory||signal.aborted)return;
      if(!validDir(info))throw Error();
      set({petsDir:info});
    }catch{if(id===directory)set({actionError:"桌宠安装目录未能读取或打开。"});}
  }
  async function change(kind:"install"|"remove"|"import",target=""){
    if(signal.aborted||state.busySlug||shared.pending)return false;
    const release=acquire(target||"@import");
    const revision=prefs.revision;
    try{
      let slug=target;
      if(kind==="import"){
        const result=await api?.petImportLocal?.();
        if(result?.canceled)return false;
        if(!result?.ok||!result.slug)throw Error();
        slug=result.slug;
      }else{
        if(!slug)throw Error();
        if(kind==="remove"&&!state.installed.some(p=>p.slug===target))throw Error();
        if(kind==="install"&&state.installed.some(p=>p.slug===target))throw Error();
        const action=kind==="remove"?api?.petRemove:api?.petInstall;
        if(!action)throw Error();
        const result=await action(slug);
        // 旧宿主可能没有返回体；仍须独立读回。若返回了其他标识，不能凭列表猜测本次操作成功。
        if(result!==undefined&&result?.slug!==slug)throw Error();
      }
      if(signal.aborted)return false;
      const list=await readInstalled();
      if(signal.aborted||!list)throw Error();
      const item=list.find(p=>p.slug===slug);
      if(kind==="remove"?!!item:!item||!!item.broken)throw Error();
      const pref=state.pref;
      if(pref&&revision===prefs.revision){
        if(kind==="remove"&&pref.slug===slug)prefs.sync({...pref,slug:""});
        if(kind!=="remove"&&(!pref.slug||(kind==="install"&&pref.slug===slug&&!pref.enabled))){
          await state.setPref({slug,enabled:true});
        }
      }
      return !signal.aborted;
    }catch{set({actionError:unknown});return false;}
    finally{release();}
  }
  let state:PetsState={
    galleryQuery:"",pref:null,installed:[],installedLoading:false,gallery:[],galleryTotal:0,galleryShown:0,
    galleryLoading:false,galleryError:null,galleryFromCache:false,busySlug:shared.pending?.slug??null,actionError:null,petsDir:null,
    async init(){
      if(signal.aborted)return;
      const id=++init;
      // 先等旧页已提交的磁盘变更落地，再由新页只读核对；此时点击不会重复投递。
      while(shared.pending&&!signal.aborted)await shared.pending.done;
      if(signal.aborted||id!==init)return;
      const rev=prefs.revision;
      set({actionError:null,busySlug:null});
      const pref=async()=>{
        if(shared.writes&&shared.current){set({pref:shared.current});return;}
        try{
          const value=await api?.petGetPref?.();
          if(id!==init||signal.aborted||rev!==prefs.revision)return;
          if(!validPref(value))throw Error();
          prefs.sync(value);
        }catch{if(id===init&&rev===prefs.revision)set({actionError:"桌宠偏好读取失败。"});}
      };
      await Promise.all([pref(),readInstalled(),readDirectory(false)]);
    },
    syncPref(pref){if(!signal.aborted&&validPref(pref))prefs.sync(pref);},
    async setPref(patch){
      if(signal.aborted||!state.pref)return;
      set({actionError:null});
      shared.writes++;
      try{await prefs.enqueue(patch,async diff=>{
        // 已排队的用户偏好必须写完；不能把离页误作撤销已确认的选择。
        const reply=await api?.petSetPref?.(diff);
        if(!validPref(reply))throw Error();
        return reply;
      });}finally{shared.writes--;}
    },
    async loadInstalled(){await readInstalled();},
    async loadGallery(options){
      if(signal.aborted)return;
      const id=++gallery,query=options?.query??"",snapshot=changed;
      set({galleryLoading:true,galleryError:null});
      try{
        const reply=await api?.petListManifest?.({query,force:!!options?.force});
        if(id!==gallery||signal.aborted)return;
        if(!reply)throw Error("no-bridge");
        if(!Array.isArray(reply.pets)||!reply.pets.every(p=>p&&typeof p.slug==="string"&&p.slug.length))throw Error();
        const local=new Set(state.installed.map(p=>p.slug));
        const list=snapshot===changed?reply.pets:reply.pets.map(p=>({...p,installed:local.has(p.slug)}));
        set({gallery:list,galleryLoading:false,galleryQuery:query,galleryShown:reply.shown??list.length,
          galleryTotal:reply.total??list.length,galleryFromCache:!!reply.fromCache,galleryError:reply.error||null});
      }catch(e){if(id===gallery)set({galleryLoading:false,galleryError:e instanceof Error&&e.message==="no-bridge"?"当前桌面宿主未提供图库读取入口。":"图库应答未能确认，请刷新重试。"});}
    },
    install:slug=>change("install",slug),remove:slug=>change("remove",slug),importLocal:()=>change("import"),
    async showPet(){
      if(signal.aborted)return;
      const revision=prefs.revision;
      set({actionError:null});
      try{
        if(await api?.petShowPet?.()!==true)throw Error();
        if(!signal.aborted&&state.pref&&revision===prefs.revision)prefs.sync({...state.pref,visible:true});
      }catch{set({actionError:"没有收到桌宠重新显示的确认。"});}
    },
    loadPetsDir:()=>readDirectory(false),openPetsDir:()=>readDirectory(true),
    async setPetsDir(dir){
      if(signal.aborted||state.busySlug||shared.pending)return null;
      const stamp=++directory;
      const release=acquire("@directory");
      try{
        const result=await api?.petSetDir?.(dir);
        if(stamp!==directory||signal.aborted)return null;
        if(!result||!validDir(result)||!count(result.moved)||!count(result.skipped)||
          (dir?(!result.custom||path(result.dir)!==path(dir)):result.custom))throw Error();
        const {moved,skipped,...info}=result;
        set({petsDir:info});
        await readInstalled();
        return {moved,skipped};
      }catch{set({actionError:"未能确认安装目录迁移，请核对实际位置。"});return null;}
      finally{release();}
    },
  };
  return {
    desktop:!!api?.petGetPref,read:()=>state,
    subscribe(fn){listeners.add(fn);return ()=>listeners.delete(fn);},
    listen:fn=>api?.onPetPrefChanged?.(fn),
    browse:async()=>await api?.selectDirectory?.()??null,
    source:async slug=>await api?.petOpenPetPage?.(slug)===true,
    reveal:async slug=>await api?.petRevealPet?.(slug)===true,
  };
}
