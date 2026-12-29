import type { UpdateStatus,UpdateChannelId,ChannelProbe,ChannelSnapshot,ReleaseNote } from "../../../client/src/store/updater";
export type Channel=UpdateChannelId;
export type { UpdateStatus,ChannelSnapshot,ReleaseNote };
export type AboutView={
  appVersion:string;status:UpdateStatus;channels:ChannelSnapshot|null;
  autoDownload:boolean;releaseSource:string;releaseHistory:ReleaseNote[];
};
export type AboutBrand={body:string;eye:string;tuft:string;light:string;blue:string};
export type AboutHost={
  ids:readonly Channel[];
  read():AboutView;
  subscribe(fn:()=>void):()=>void;
  brand: AboutBrand;
  article(text:string):import("./article").Article|null;
  openRelease?(href:string):Promise<unknown>;
  rich?(target:HTMLElement, markdown:string):()=>void;
  history(force?:boolean):Promise<void>;
  auto(enabled:boolean):Promise<void>;
  channel(id:Channel|"auto"):Promise<void>;
  measure():Promise<void>;
  check():Promise<void>;download():Promise<void>;cancel():Promise<void>;
  install():Promise<void>;mirror():Promise<void>;
};

export function summary(status:UpdateStatus,version:string,source:string) {
  const cur=version?"v"+version:"当前版本";
  switch(status.state){
    case "checking":return ["正在检查更新…",cur];
    case "available":return ["发现新版本 v"+status.version,cur+"，下载完成后重启即可更新。"];
    case "downloading":return ["正在下载"+(status.version?" v"+status.version:"更新")+(status.auto?"（后台自动下载）":""),downloadPhaseDesc(status)];
    case "downloaded":return ["v"+status.version+" 已准备就绪","重启应用即可完成更新。"];
    case "none":return ["已是最新版本",cur+" · "+source];
    case "error":return ["检查更新失败",status.message];
    default:return ["软件更新",(version?"当前 "+cur:cur)+"，自动从 "+source+" 检查新版本"];
  }
}

/** 下载中各阶段的一句话说明（点击下载后马上是「连接中」，而不是等第一个数据块才有变化） */
function downloadPhaseDesc(s: Extract<UpdateStatus, { state: "downloading" }>): string {
  switch (s.phase) {
    case "connecting": return "正在连接更新服务器…";
    case "waiting": return "网络已断开，恢复后会自动接着下载，已下载的部分不会丢";
    case "retrying":
      // plan-20261022-update-route：换线路时说清「哪条线路不通、几秒后试哪条」，不再只有一句「正在重试」
      if (s.nextLabel && s.retryInMs != null) {
        const sec = Math.max(1, Math.round(s.retryInMs / 1000));
        return `${s.source || "当前线路"}连接失败，${s.retryInMs < 1000 ? "正在" : `${sec} 秒后`}尝试${s.nextLabel}，已下载的部分不会丢`;
      }
      return s.attempt && s.attempt > 1 ? `网络不稳定，正在重试（第 ${s.attempt} 次），已下载的部分不会丢` : "网络不稳定，正在重试，已下载的部分不会丢";
    case "verifying": return "下载完成，正在校验安装包…";
    default: return "下载在后台进行，可以继续使用；断网会自动续传";
  }
}

/* ── plan-20261024-update-channel：下载通道卡片 ─────────────────────────────── */

/** 字节速率 → 人读文案（与主进程上报的 bytesPerSecond 同单位：字节/秒） */
function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  const mb = bytesPerSecond / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB/s`;
  return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
}

/** 单通道测速摘要：`0.18s · 12.4 MB/s`；未测速 / 失败各有单独文案 */
export function channelMetaText(probe: ChannelProbe | undefined): string {
  if (!probe) return "未测速";
  if (!probe.ok) return "不可用";
  const sec = (probe.ms / 1000).toFixed(2);
  const speed = formatSpeed(probe.bytesPerSecond);
  return speed ? `${sec}s · ${speed}` : `${sec}s`;
}

/** 相对时间：`12 秒前`（只用于「上次测速」，超过一天就不再折算） */
export function formatAgo(testedAt: number, now: number): string {
  const sec = Math.max(0, Math.round((now - testedAt) / 1000));
  if (sec < 5) return "刚刚";
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.round(hour / 24)} 天前`;
}
