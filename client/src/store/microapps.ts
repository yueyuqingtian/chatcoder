/** 已安装微应用缓存（plan-693-2868 P1 / P4）。
 *
 *  为什么要有这一层，而不是各调用点自己 fetch：
 *  ① `/` 菜单的「微应用」分组与工具卡的「查看界面」要的是**同一份**库内清单；
 *  ② `microapp_call` 的参数里只有 appId + method，**没有 version**，
 *     而右侧面板的标签要求 `meta.version` 非空才肯渲染（见 MicroAppPanel）——
 *     工具卡点「查看界面」时必须能从清单里把 version / entry 补出来；
 *  ③ 只改一处（`api.listMicroApps`）就能让 P4 接上真实 `/api/microapps` 路由。
 *
 *  失败即空列表：后端不可用时不该在输入框里弹错，菜单照常展示「还没有微应用」空态。
 */
import { create } from "zustand";
import { api, type MicroAppOut } from "../api/client";

type MicroWrite={kind:"import"|"install"|"remove";key:string};

interface MicroAppsState {
  /** 市场、文件选择器和已安装页共用的一次本机变更，不随路由或弹层销毁。 */
  operation:MicroWrite|null;
  items: MicroAppOut[];
  /** 与清单同一次响应，不为查看库目录再读取全量条目。 */
  libraryRoot: string;
  /** 是否已成功取过一次（失败不算，下次进菜单会重试） */
  loaded: boolean;
  loading: boolean;
  /** 最近一次**成功**拉取的时间戳（0 = 还没成功过）：菜单据此判断要不要补一次 */
  loadedAt: number;
  /** 拉取清单；force=true 时忽略 loaded（安装 / 删除微应用后刷新用） */
  load: (force?: boolean) => Promise<void>;
  /** 菜单打开时调用：距上次成功拉取超过 ttlMs 才补一次（store 侧去重，热路径不进击键） */
  refreshIfStale: (ttlMs?: number) => Promise<void>;
  /** 按 appId 取一条（含 version / entry）——「查看界面」用它补齐参数 */
  resolve: (appId: string) => MicroAppOut | undefined;
}

export const useMicroAppsStore = create<MicroAppsState>((_set, get) => ({
  operation:null,
  items: [],
  libraryRoot: "",
  loaded: false,
  loading: false,
  loadedAt: 0,

  load: async (force = false) => {
    if (!force && get().loaded && !get().loading) return;
    // 菜单保持旧的静默失败约定。市场和设置直接读严格回执，不把失败当成“空库”。
    await reloadMicroApps(force).catch(()=>undefined);
  },

  refreshIfStale: async (ttlMs = 3000) => {
    const { loaded, loadedAt } = get();
    // 刚拉过就不重复：`/` 菜单一开一关很轻，但后端每次都要扫一遍磁盘库（§6.5 的 list 实现）
    if (loaded && Date.now() - loadedAt < ttlMs) return;
    // TTL 命中请求只共享当前批次；真正写后复核才强制开启新批次。
    await reloadMicroApps().catch(()=>undefined);
  },

  resolve: (appId) => get().items.find((m) => m.appId === appId),
}));

/** 同一窗口的入口必须原子互斥；旧操作的 finally 不可释放新操作。 */
export function beginMicroWrite(kind:MicroWrite["kind"],key:string){
  if(useMicroAppsStore.getState().operation)return;
  const lease={kind,key};
  useMicroAppsStore.setState({operation:lease});
  return ()=>{
    if(useMicroAppsStore.getState().operation===lease)useMicroAppsStore.setState({operation:null});
  };
}

let epoch=0;
let active:Promise<MicroAppOut[]>|undefined;

/** 同一批只读共享一个请求。写入后的强制复核不能被早于写入的慢回包覆盖。 */
export function reloadMicroApps(fresh=false):Promise<MicroAppOut[]>{
  if(active&&!fresh)return active;
  const ticket=++epoch;
  const data=async()=>{
    try{
      const result=await api.listMicroApps();
      if(ticket!==epoch)return newest();
      // 旧的无微应用环境可能只返回空数组。非空裸数组和有问题的条目不能当作有效回执。
      const prior:unknown=result;
      const oldEmpty=Array.isArray(prior)&&!prior.length||prior!=null&&typeof prior==="object"
        &&!("apps" in prior)&&"items" in prior&&Array.isArray(prior.items)&&!prior.items.length;
      const items=oldEmpty?[]:result?.apps;
      if(!Array.isArray(items)||items.some(m=>typeof m?.appId!=="string"||!m.appId.trim()
        ||typeof m.version!=="string"||!m.version.trim()))throw Error("微应用列表格式不完整");
      const libraryRoot=typeof result?.root==="string"?result.root:"";
      useMicroAppsStore.setState({items,libraryRoot,loaded:true,loading:false,loadedAt:Date.now()});
      return items;
    }catch(error){
      if(ticket!==epoch)return newest();
      useMicroAppsStore.setState({items:[],libraryRoot:"",loaded:false,loading:false,loadedAt:0});
      throw error;
    }finally{
      if(ticket===epoch)active=undefined;
    }
  };
  const task=active=Promise.resolve().then(data);
  useMicroAppsStore.setState({loading:true});
  return task;
}

async function newest(){
  if(active)return active;
  const store=useMicroAppsStore.getState();
  if(!store.loaded)throw Error("未能刷新微应用列表");
  return store.items;
}

export function installedVersion(rows:readonly MicroAppOut[],appId:string,version:string){
  return rows.some(row=>row.appId===appId&&(row.version===version||row.installedVersions?.includes(version)));
}
