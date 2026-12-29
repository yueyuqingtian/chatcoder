/** 拓展页第四标签「微应用」（plan-693-2868 D1 / §7 P4-2、P5）。
 *
 *  为什么单独成文件而不是塞进 MarketPanel：市场三类（插件 / 技能 / 连接器）的数据源是
 *  `/api/market/*`，微应用走 `/api/microapps` + `/api/community`（D11「不扩 MarketKind」）——
 *  两套接口、两套动作（注入 / 查看界面 / 发布 / 撤回），混在一个组件里只会让两边都难读。
 *  MarketPanel 只负责标签切换，内容在这里。
 *
 *  三条产品约束：
 *  ① 「注入到输入框」只注入引用、**不打开右侧面板**（与 P1 的 / 菜单同语义，§7 P1）；
 *     chip 的构造复用 ComposerCore 里那份（跨组件用 `chatcoder:composer-microapp` 事件传达）。
 *  ② 发布 / 撤回走 Electron IPC（`api/community.ts`），PAT 不出主进程（D20）；
 *     首次发布先弹 PAT 引导（D36），不在设置页静默等待。
 *  ③ 撤回只移除索引条目、包保留（D35）——确认文案必须说清这一点，否则用户不敢点。
 */
import {
  useCallback, useEffect, useMemo, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  api,
} from "../../api/client";
import {
  communityBridge, communityBridgeAvailable, communityErrorText,
  type CommunityProgress,
} from "../../api/community";
import { usePanelStore, bucketSessionId } from "../../store/panel";
import { beginMicroWrite,installedVersion,reloadMicroApps,useMicroAppsStore } from "../../store/microapps";
import { formatBytes,microLookup,microRows,type MicroAppRow,type MicroShelf } from "../../../../frontend/src/market/microCatalog";
import { useMicroDirectories } from "./useMicroDirectories";
import { LegacyCardWindow } from "./LegacyCardWindow";
import { describeExtError, useMicroappsExtStore } from "../../store/microappsExt";
import { notify } from "../../store/toast";
import { injectMicroAppRef } from "../../utils/microappInject";
import { openMicroAppWindow } from "../../utils/microappWindow";
import { ConfirmDialog } from "../ConfirmDialog";
import { Modal } from "../Modal";
import { Badge, Button, Empty, Input, Menu, Tooltip } from "../ui";
import {
  IconArrowUpRight, IconBox, IconDownload, IconExternalLink, IconMoreHorizontal, IconPuzzle, IconTrash,
} from "../icons";

/** 发布进度阶段 → 中文（主进程的 stage 名见 community-github.cjs） */
const STAGE_TEXT: Record<string, string> = {
  hashing: "正在计算包哈希…",
  auth: "正在校验 GitHub Token…",
  "staging-repo": "正在准备中转仓库…",
  release: "正在创建中转 Release…",
  uploading: "正在上传包…",
  issue: "正在提交发布 issue…",
  waiting: "等待 Actions 处理（最长 5 分钟）…",
  done: "已完成",
  error: "失败",
};

/** 外链一律交给主进程打开（网页版没有 preload 桥，静默忽略；不在这里另做一套降级）。 */
function openExternal(url: string) {
  const w = window as Window & { chatcoderAPI?: { openExternal?: (u: string) => Promise<unknown> } };
  void w.chatcoderAPI?.openExternal?.(url);
}

/** 来源徽标（plan-693-2868 D15/D16）：与卡片其它徽标同一档 `xs`，颜色只区分「来自社区 / 来自本机」。 */
const SOURCE_BADGE: Record<MicroAppRow["source"], { label: string; tone: "neutral" | "accent" | "info" }> = {
  local: { label: "本地", tone: "neutral" },
  import: { label: "本地导入", tone: "accent" },
  community: { label: "社区", tone: "info" },
};

export function MicroAppsPanel({query,reloadToken=0,render}:{
  query:string;reloadToken?:number;render?:(s:MicroShelf)=>import("react").ReactNode;
}){
  const {local,community,loading,canInstall:ready,load,info,localError,communityError}=useMicroDirectories(reloadToken);
  const operation=useMicroAppsStore(s=>s.operation);
  const canInstall=ready&&!operation;
  const busy=operation?.kind==="install"?operation.key:null;
  const opening=useRef(new Set<string>());

  // ── 发布 / 撤回 ───────────────────────────────────────────
  const [publishTarget, setPublishTarget] = useState<MicroAppRow | null>(null);
  const [tokenSaved, setTokenSaved] = useState<boolean | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const [pkgPath, setPkgPath] = useState("");
  const [publishDesc, setPublishDesc] = useState("");
  const [publishing, setPublishing] = useState(false);
  const [progress, setProgress] = useState<CommunityProgress | null>(null);
  const [publishResult, setPublishResult] = useState<{ ok: boolean; text: string; url?: string } | null>(null);
  const [withdrawTarget, setWithdrawTarget] = useState<MicroAppRow | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  /** 桌面上才有发布能力（网页版没有 preload 桥） */
  const hasBridge = communityBridgeAvailable();
  /** plan-external-microapps：外置微应用清单（主进程扫 ~/.chatcoder/microapps-ext）。
   *  它和本机库是两套来源：本机库走 `/api/microapps`，外置的带自己的进程。但**展示上不做区分**——
   *  用户要求它就是一个普通微应用：同一张卡片网格、同样只显示名称/说明/版本/来源，
   *  点卡片即打开界面（进程由宿主按需拉起）。 */
  const extItems = useMicroappsExtStore((s) => s.items);
  const extAvailable = useMicroappsExtStore((s) => s.available);
  const extError = useMicroappsExtStore((s) => s.error);
  /** 正在拉起进程的那一行（只用于防重复点击；卡片上没有操作按钮） */
  const [extBusy, setExtBusy] = useState<string | null>(null);
  /** 进度订阅的取消函数：弹窗关闭 / 卸载时必须退订，否则监听越积越多 */
  const unsubRef = useRef<(() => void) | null>(null);

  /** 外置微应用：点卡片 = 打开界面。先让主进程把进程拉起来拿到真实地址，再开独立窗口。 */
  const openExtInterface = async (row: MicroAppRow) => {
    if(opening.current.has(row.key))return;
    const store = useMicroappsExtStore.getState();
    const item = store.resolve(row.appId);
    if (item && !item.valid) {
      notify.error(`微应用声明不完整：${item.problems.join("；")}`);
      return;
    }
    if(!item||!row.external)return;
    opening.current.add(row.key);
    setExtBusy(row.key);
    try {
      if(item.state==="running"&&item.url){
        await openMicroAppWindow({appId:row.appId,version:row.version,externalUrl:item.url,name:row.name});
        return;
      }
      const res = await store.start(row.appId);
      if (!res.ok || !res.url) {
        notify.error(describeExtError(String(res.error || "")));
        return;
      }
      await openMicroAppWindow({ appId: row.appId, version: row.version, externalUrl: res.url, name: row.name });
    }catch{
      notify.error("未能打开微应用，请在「已安装」核对运行状态。");
    } finally {
      opening.current.delete(row.key);
      setExtBusy(active=>active===row.key?null:active);
    }
  };

  useEffect(()=>()=>{unsubRef.current?.();},[]);
  const rows=useMemo(()=>microRows(local,extItems,community?.apps??[]),[local,extItems,community]);
  const search=useMemo(()=>microLookup(rows),[rows]);
  const visible=useMemo(()=>search(query),[search,query]);
  const warnings:string[]=[];
  if(localError)warnings.push("本机库未能读取，请刷新后再安装。");
  if(communityError)warnings.push("无法读取社区，本机库不受影响。请刷新后再试。");
  if(extAvailable&&extError)warnings.push("外置微应用清单读取失败："+describeExtError(extError));

  /** 注入到输入框：写草稿 + 通知已挂载的输入框（两条通道见 utils/microappInject），
   *  **不打开面板**——注入 ≠ 打开界面（§7 P1 验收）。 */
  const inject = (row: MicroAppRow) => {
    injectMicroAppRef({ appId: row.appId, label: row.name, version: row.version });
    notify.success(`已注入「${row.name}」：回到对话页即可看到引用（随消息发送给 AI）`);
  };

  /** 查看界面：用户显式点击才打开（§7 P1 验收「注入不弹窗」）。
   *
   *  为什么要开**独立窗口**而不是右侧面板标签：设置页不属于任何会话，面板按会话分桶，
   *  开进去用户根本看不到（表现为「点了没反应」）。独立窗口是应用级窗口，与会话解耦；
   *  会话 id 仍按「用户最后停留的会话桶」带上，AI 侧的工作区定位不因此丢失。 */
  const openInterface = (row: MicroAppRow) => {
    void openMicroAppWindow({
      appId: row.appId,
      version: row.version,
      sessionId: bucketSessionId(usePanelStore.getState().activeBucket),
      name: row.name,
    });
  };

  /** 社区安装：装完默认不启用 → 重新拉一次本机库把它变成「已安装」行。 */
  const installFromCommunity = async (row: MicroAppRow) => {
    if(!canInstall||row.installed||row.external||!rows.includes(row))return;
    const release=beginMicroWrite("install",row.key);
    if(!release)return;
    try{
      const result=await api.installCommunityApp(row.appId,row.version);
      // 同一份新目录同时供市场、命令菜单与工具卡使用，不再额外请求社区和桌面目录。
      const next=await reloadMicroApps(true);
      if(result?.ok===false||result?.appId!==row.appId||result.version!==row.version
        ||result.enabled!==false||!installedVersion(next,row.appId,row.version))throw Error();
      notify.success(`已安装「${row.name}」${row.version}：默认不打开界面，需要时点「查看界面」`);
    }catch{
      notify.error("未能确认安装结果。请在「已安装」核对，避免重复安装。");
    }finally{release();}
  };

  /** 社区仓库（`owner/repo`）：发布 / 撤回时**显式**传给主进程。
   *
   *  为什么要显式传：主进程也存了一份仓库地址（`community:set-repo`），但设置页写的是
   *  Python 侧的 `community_repo`，两份可能不同步——只靠主进程那份会出现
   *  「设置里明明填了仓库，点发布却报 NO_REPO」。这里取社区列表返回的那份（就是服务端
   *  实际在用的），取不到再退回设置项。 */
  const resolveRepo = useCallback(async (): Promise<string | undefined> => {
    const fromList = community?.repo?.trim();
    if (fromList) return fromList;
    try {
      const s = await api.getGlobalSettings();
      return s.community_repo?.trim() || undefined;
    } catch {
      return undefined;
    }
  }, [community?.repo]);

  const openPublish = async (row: MicroAppRow) => {
    setPublishTarget(row);
    setPkgPath("");
    setPublishDesc(row.description);
    setPublishResult(null);
    setProgress(null);
    setTokenInput("");
    // D36：先看有没有存过 PAT —— 没有就地把引导页放在同一弹窗的第一步，不另开一个
    const st = await communityBridge.tokenStatus();
    setTokenSaved(st.ok ? st.saved : null);
  };

  const closePublish = () => {
    unsubRef.current?.();
    unsubRef.current = null;
    setPublishTarget(null);
    setPublishing(false);
  };

  const saveToken = async () => {
    const st = await communityBridge.setToken(tokenInput.trim());
    if (!st.ok) {
      notify.error(communityErrorText(st.code, st.message));
      return;
    }
    setTokenSaved(st.saved);
    setTokenInput("");
    notify.success(
      st.encrypted
        ? "GitHub Token 已加密保存"
        : "GitHub Token 已保存（本机系统加密不可用，以明文+仅本人可读权限保存）",
    );
  };

  /** 选包：主进程只接受 .ccapp / .zip（community-github.cjs:844），这里按同一口径过滤。 */
  const pickPackage = async () => {
    const files = await window.chatcoderAPI?.selectFiles?.(
      [{ name: "微应用包", extensions: ["ccapp", "zip"] }],
    );
    const picked = files?.[0];
    if (picked) setPkgPath(picked);
  };

  const doPublish = async () => {
    const row = publishTarget;
    if (!row || !pkgPath) return;
    setPublishing(true);
    setProgress({ stage: "hashing", percent: 0 });
    setPublishResult(null);
    // 进度事件只带 stage/percent，不知道怎么对应到哪一行，所以展示在弹窗里跟着这次发布走
    unsubRef.current?.();
    unsubRef.current = communityBridge.onProgress((p) => setProgress(p));
    try {
      // manifest 交给主进程从库里读：它在打包/上传链路里本来就要用，前端复制一份只会带来不一致
      const detail = await api.getMicroApp(row.appId).catch(() => null);
      const repo = await resolveRepo();
      const res = await communityBridge.publish({
        appId: row.appId,
        version: row.version,
        filePath: pkgPath,
        manifest: detail?.manifest ?? undefined,
        desc: publishDesc.trim() || undefined,
        authorId: (await api.getCommunityIdentity().catch(() => null))?.userId,
        repo,
      });
      if (res.ok) {
        const timedOut = res.code === "TIMEOUT";
        setPublishResult({
          ok: true,
          text: timedOut
            ? communityErrorText("TIMEOUT", res.message)
            : `已发布到社区（issue #${res.issueNumber ?? "?"}）${res.comment ? `：${res.comment}` : ""}`,
          url: res.issueUrl,
        });
        // 索引有 CDN 缓存（D30）：刚发布最长 5 分钟不可见，刷新一次即可拿到 Actions 的写入结果
        await load({ refresh: true });
      } else {
        setPublishResult({ ok: false, text: communityErrorText(res.code, res.message) });
      }
    } catch (e) {
      setPublishResult({ ok: false, text: `发布失败：${String(e)}` });
    } finally {
      unsubRef.current?.();
      unsubRef.current = null;
      setPublishing(false);
    }
  };

  const doWithdraw = async () => {
    const row = withdrawTarget;
    setWithdrawTarget(null);
    if (!row) return;
    setWithdrawing(true);
    try {
      const repo = await resolveRepo();
      const res = await communityBridge.withdraw({
        appId: row.appId,
        version: row.version,
        authorId: (await api.getCommunityIdentity().catch(() => null))?.userId,
        repo,
      });
      if (res.ok) {
        notify.success(
          res.code === "TIMEOUT"
            ? communityErrorText("TIMEOUT", res.message)
            : `已撤回「${row.name}」${row.version}：只移除了社区索引条目，已发布的包仍然保留`,
        );
        await load({ refresh: true });
      } else {
        notify.error(communityErrorText(res.code, res.message));
      }
    } catch (e) {
      notify.error(`撤回失败：${String(e)}`);
    } finally {
      setWithdrawing(false);
    }
  };

  return (
    <div className="mkt-microapp">
      {render?render({rows:visible,query,loading,busy,extBusy,info,warnings,hasBridge,canInstall,
        canPublish:community?.enabled!==false,withdrawing,open:openInterface,inject,
        openExternal:row=>void openExtInterface(row),install:row=>void installFromCommunity(row),
        publish:row=>void openPublish(row),withdraw:setWithdrawTarget,
      }):<>
      <div className="mkt-microapp-hint" role="status">{info}</div>
      {warnings.map(text=><div key={text} className="mkt-microapp-warn" role="alert">{text}</div>)}

      {/* 首屏骨架：形状与真实卡片一致（复用 market.css 的 .mkt-sk 系列），避免加载完成时整页跳动 */}
      {loading && visible.length === 0 && (
        <div className="mkt-grid" aria-busy="true" aria-label="正在加载">
          {Array.from({ length: 6 }, (_, i) => (
            <div className="mkt-card is-skeleton" key={i} style={{ ["--i" as string]: i }}>
              <div className="mkt-card-head">
                <span className="mkt-sk mkt-sk-ic" />
                <span className="mkt-card-title">
                  <span className="mkt-sk mkt-sk-line" style={{ width: "58%" }} />
                  <span className="mkt-sk mkt-sk-line is-sm" style={{ width: "32%" }} />
                </span>
              </div>
              <span className="mkt-sk mkt-sk-line" style={{ width: "96%" }} />
              <span className="mkt-sk mkt-sk-line" style={{ width: "72%" }} />
              <div className="mkt-card-foot">
                <span className="mkt-sk mkt-sk-pill" />
                <span className="mkt-sk mkt-sk-btn" />
              </div>
            </div>
          ))}
        </div>
      )}

      {!loading && visible.length === 0 && (
        <Empty
          title={query.trim() ? `没有匹配「${query.trim()}」的微应用` : "还没有微应用"}
          desc={query.trim()
            ? "换个关键词试试，或者在对话里让 AI 帮你创建一个"
            : "点上方「导入微应用包」选择 .ccapp 或 .zip 文件，也可以让 AI 帮你创建。"}
        />
      )}

      {/* 卡片网格：与插件 / 技能 / 连接器同一套 .mkt-grid > .mkt-card（不另立卡片类）。
          rows 已把本机已装的排在前面、社区独有的排在后面。
          卡片本体的可点性按行区分：
           · 外置微应用 = 一个普通微应用，**整张卡片可点**即打开界面（卡片内没有任何按钮）；
           · 本机库 / 社区条目仍是「只让操作区响应」（它们没有详情弹窗，整卡可点会看起来像能点却没事发生）。 */}
      {visible.length > 0 && (
        <LegacyCardWindow count={visible.length} pending={loading} draw={i=>{
            const row=visible[i]!;
            const openable = Boolean(row.external);
            return (
            <div
              key={row.key}
              role={openable?"button":"listitem"}
              aria-setsize={openable?undefined:visible.length} aria-posinset={openable?undefined:i+1}
              className={"mkt-card" + (openable ? " is-openable" : "") + (extBusy === row.key ? " is-busy" : "")}
              style={{ ["--i" as string]: Math.min(i, 11) }}
              {...(openable ? {
                "data-at": i,
                tabIndex: 0,
                "aria-label": `打开 ${row.name}`,
                onClick: () => void openExtInterface(row),
                onKeyDown: (e: ReactKeyboardEvent<HTMLDivElement>) => {
                  if (e.key !== "Enter" && e.key !== " ") return;
                  e.preventDefault();
                  void openExtInterface(row);
                },
              } : {})}
            >
              <div className="mkt-card-head">
                <span className="mkt-microapp-ic" aria-hidden>
                  <IconPuzzle size={22} />
                </span>
                <span className="mkt-card-title">
                  <Tooltip content={`${row.appId}@${row.version} · ${formatBytes(row.sizeBytes)}`}>
                    <span className="mkt-card-name" tabIndex={openable?undefined:0}
                        aria-label={row.name+" · "+row.appId+"@"+row.version+" · "+formatBytes(row.sizeBytes)}>{row.name}</span>
                  </Tooltip>
                  {row.author && <span className="mkt-card-author">{row.author}</span>}
                </span>
              </div>
              <p className="mkt-card-desc">{row.description || "暂无说明"}</p>
              <div className="mkt-card-foot">
                <span className="mkt-card-tags">
                  <Badge size="xs" tone="neutral">v{row.version}</Badge>
                  <Badge size="xs" tone={SOURCE_BADGE[row.source].tone}>{SOURCE_BADGE[row.source].label}</Badge>
                  {row.published && <Badge size="xs" tone="success">已发布</Badge>}
                  {row.perms.length > 0 && (
                    <Tooltip content={`声明权限：${row.perms.join("、")}`}>
                      <Badge size="xs" tone="neutral" tabIndex={0} aria-label={"声明权限："+row.perms.join("、")}>权限 {row.perms.length} 项</Badge>
                    </Tooltip>
                  )}
                </span>
                {/* 外置微应用不渲染操作区：它没有注入 / 发布 / 安装语义，点卡片就是唯一的操作 */}
                {!row.external && (
                <span className="mkt-card-ops">
                  {/* 底部只留**一个**主操作：已装 → 注入（最常用）；未装 → 安装。
                      其余动作（查看界面 / 发布 / 撤回）全部收进右侧「更多」菜单，
                      撤回是破坏性操作，放在菜单末尾并用分隔线隔开（AGENTS §2.1 第 5 条）。 */}
                  {row.installed ? (
                    <>
                      <Tooltip content="把微应用引用放进输入框（不打开右侧面板）">
                        <Button variant="secondary" size="xs" data-at={i} onClick={() => inject(row)}>
                          注入到输入框
                        </Button>
                      </Tooltip>
                      <Menu
                        align="end"
                        trigger={
                          <button type="button" className="ui-icon-btn size-xs" aria-label={`${row.name} 更多操作`}>
                            <IconMoreHorizontal size={15} />
                          </button>
                        }
                        entries={[
                          {
                            key: "open",
                            label: "查看界面",
                            icon: <IconBox size={12} />,
                            onSelect: () => openInterface(row),
                          },
                          ...(hasBridge ? [{
                            key: "publish",
                            label: "发布到社区",
                            icon: <IconArrowUpRight size={12} />,
                            disabled: community?.enabled === false,
                            divider: row.published,
                            onSelect: () => void openPublish(row),
                          }] : []),
                          ...(hasBridge && row.published ? [{
                            key: "withdraw",
                            label: "撤回（只移除索引，包保留）",
                            icon: <IconTrash size={12} />,
                            danger: true,
                            disabled: withdrawing,
                            onSelect: () => setWithdrawTarget(row),
                          }] : []),
                        ]}
                      />
                    </>
                  ) : (
                    <Tooltip content="下载并安装到本机微应用库（装完默认不打开界面）">
                      <Button
                        variant="primary"
                        size="xs"
                        icon={<IconDownload size={12} />}
                        disabled={busy!==null||!canInstall}
                        data-at={i} loading={busy === row.key}
                        onClick={() => void installFromCommunity(row)}
                      >
                        安装
                      </Button>
                    </Tooltip>
                  )}
                </span>
                )}
              </div>
            </div>
            );
        }}/>
      )}

      </>}
      {/* ── 发布弹窗（含首次的 PAT 引导，D36）── */}
      <Modal
        open={publishTarget !== null}
        onClose={closePublish}
        title={`发布到社区${publishTarget ? `：${publishTarget.name} v${publishTarget.version}` : ""}`}
        subtitle="发布走 GitHub issue：软件把包传到你的中转 Release，再请社区仓库的 Actions 收录索引"
        width={620}
        footer={
          tokenSaved ? (
            <>
              <Button variant="ghost" size="sm" onClick={closePublish}>关闭</Button>
              <Button
                variant="primary"
                size="sm"
                loading={publishing}
                disabled={!pkgPath || publishing}
                onClick={() => void doPublish()}
              >
                发布
              </Button>
            </>
          ) : null
        }
      >
        {tokenSaved === null ? (
          // null = 还在查本机有没有存过 PAT：不先渲染发布表单，避免「刚打开就闪一下换成引导页」
          <div className="mkt-microapp-publish-note">正在检查本机的 GitHub Token…</div>
        ) : tokenSaved === false ? (
          // D36：首次发布才引导填 PAT，不放进设置页静默等待
          <div className="mkt-microapp-publish">
            <div className="mkt-microapp-publish-note">
              发布需要一个 <b>GitHub Personal Access Token</b>（勾选 <code>public_repo</code> 即可）：
              它只保存在本机（主进程加密存储），用来把你的包传到自己的仓库并提交一条发布 issue，
              不会上传到 ChatCoder 的服务器。
            </div>
            <div className="mkt-microapp-publish-row">
              <Input
                placeholder="ghp_… 或 github_pat_…"
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
                aria-label="GitHub Personal Access Token"
              />
              <Button variant="primary" size="sm" disabled={!tokenInput.trim()} onClick={() => void saveToken()}>
                保存
              </Button>
            </div>
            <Button
              variant="ghost"
              size="sm"
              icon={<IconExternalLink size={12} />}
              onClick={() => openExternal("https://github.com/settings/tokens/new?scopes=public_repo&description=ChatCoder")}
            >
              去 GitHub 创建 Token
            </Button>
          </div>
        ) : (
          <div className="mkt-microapp-publish">
            <div className="mkt-microapp-publish-row">
              <Input
                placeholder="选择要发布的 .ccapp / .zip 包"
                value={pkgPath}
                onChange={(e) => setPkgPath(e.target.value)}
                aria-label="微应用包路径"
              />
              <Button variant="secondary" size="sm" onClick={() => void pickPackage()}>选择文件</Button>
            </div>
            <div className="mkt-microapp-publish-row">
              <Input
                placeholder="一句话说明（可留空，默认用应用的说明）"
                value={publishDesc}
                onChange={(e) => setPublishDesc(e.target.value)}
                aria-label="发布说明"
              />
            </div>
            <div className="mkt-microapp-publish-note">
              包体积上限 100MB。发布后 Actions 需要几十秒到几分钟处理，索引有 CDN 缓存，最长 5 分钟内才能在列表看到。
            </div>
            {progress && (
              <div className="mkt-microapp-progress">
                <div className="mkt-microapp-progress-text">
                  {STAGE_TEXT[progress.stage] || progress.stage}
                  {typeof progress.percent === "number" && progress.stage === "uploading" ? ` ${progress.percent}%` : ""}
                </div>
                <div className="mkt-microapp-progress-track">
                  <span
                    className="mkt-microapp-progress-fill"
                    style={{ width: `${typeof progress.percent === "number" ? Math.max(2, Math.min(100, progress.percent)) : 12}%` }}
                  />
                </div>
                {progress.issueUrl && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<IconExternalLink size={12} />}
                    onClick={() => openExternal(String(progress.issueUrl))}
                  >
                    查看发布 issue
                  </Button>
                )}
              </div>
            )}
            {publishResult && (
              <div className={"mkt-microapp-result" + (publishResult.ok ? " is-ok" : " is-err")}>
                {publishResult.text}
                {publishResult.url && (
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<IconExternalLink size={12} />}
                    onClick={() => openExternal(String(publishResult.url))}
                  >
                    打开 issue
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* ── 撤回确认（D35：只删索引条目，包保留）── */}
      <ConfirmDialog
        open={withdrawTarget !== null}
        title="从社区撤回"
        message={`将从社区索引里移除「${withdrawTarget?.name ?? ""}」${withdrawTarget?.version ? ` v${withdrawTarget.version}` : ""}。\n\n只移除索引条目，已经发布的包仍然保留（别人已有的下载链接不会失效）。此操作不可恢复（可重新发布）。`}
        confirmLabel="撤回"
        danger
        onCancel={() => setWithdrawTarget(null)}
        onConfirm={() => void doWithdraw()}
      />
    </div>
  );
}
