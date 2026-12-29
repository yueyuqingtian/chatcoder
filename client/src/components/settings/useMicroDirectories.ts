import { useCallback,useEffect,useRef,useState } from "react";
import { api,type CommunityListOut } from "../../api/client";
import { reloadMicroApps,useMicroAppsStore } from "../../store/microapps";
import { useMicroappsExtStore } from "../../store/microappsExt";

/** 三个目录独立完成。社区离线不阻挡本机库；刷新晚到也不能覆盖较新的请求。 */
export function useMicroDirectories(reloadToken:number){
  const local=useMicroAppsStore(s=>s.items);
  const localReady=useMicroAppsStore(s=>s.loaded);
  const localBusy=useMicroAppsStore(s=>s.loading);
  const [community,setCommunity]=useState<CommunityListOut|null>(null);
  const [communityError,setCommunityError]=useState(false);
  const [pending,setPending]=useState(true);
  const active=useRef(0),last=useRef(reloadToken);

  const load=useCallback(async(opts?:{refresh?:boolean})=>{
    const request=++active.current;
    const refresh=!!opts?.refresh;
    setPending(true);
    const ext=useMicroappsExtStore.getState();
    if(ext.available)void ext.load(true).catch(()=>undefined);
    const list=useMicroAppsStore.getState();
    const localRead=refresh?reloadMicroApps(true):list.refreshIfStale();
    const remoteRead=api.listCommunityApps({refresh}).then(result=>{
      if(request!==active.current)return;
      if(!result||(!Array.isArray(result.apps)&&result.enabled!==false))throw Error();
      setCommunity(result);
      setCommunityError(false);
    }).catch(()=>{
      if(request===active.current)setCommunityError(true);
    }).finally(()=>{
      if(request===active.current)setPending(false);
    });
    await Promise.allSettled([localRead,remoteRead]);
  },[]);

  useEffect(()=>{
    const refresh=reloadToken!==last.current;
    last.current=reloadToken;
    void load({refresh});
    return ()=>{active.current++;};
  },[reloadToken,load]);

  const localError=!localReady&&!localBusy;
  const loading=pending||localBusy;
  const canInstall=localReady&&!localBusy&&!pending&&!communityError&&!!community?.enabled;
  const info=community?.enabled===false
    ?"社区未配置：只显示本机库里的微应用（在「设置 → 拓展 → 微应用」里填社区仓库地址可打开社区）"
    :community?.stale
      ?`社区暂不可达，以下为上次缓存的内容（${community.staleSeconds?`约 ${Math.round(community.staleSeconds/60)} 分钟前`:"过期缓存"}）`
      :pending?"正在更新社区目录，本机已安装的微应用可直接使用。":
        "本机已装的微应用可直接注入对话；社区条目点「安装」后进本机库";
  return {local,community,loading,canInstall,load,info,localError,communityError};
}
