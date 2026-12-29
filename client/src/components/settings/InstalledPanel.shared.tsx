import { useState } from "react";
import { useChatStore } from "../../store/chat";
import { IconBox, IconPlug, IconZap, IconPuzzle } from "../icons";
import { toneOf } from "./MarketPanel";

/** plan-693-2868（D1 / §7 P4-3）：「拓展」第四类 = 微应用。
 *
 *  与前三类的语义差异（这是本页最容易写错的一处）：
 *  - 插件 / 技能 / 连接器都有「启用」状态（是否注入 AI 的工具面或上下文）；
 *  - **微应用没有启用/停用**：它装进库就能被 `/` 菜单注入、被 `microapp_call` 调用，
 *    界面是否打开由用户主动触发（内置的在「拓展 → 微应用」卡片菜单里，外置的额外由宿主
 *    按需拉起自己的进程）。所以 microapp 行**不渲染 Switch**，
 *    计数也只表示「装了几个」，不表示「启用了几个」（§6.4「默认不启用」指的是不自动打开界面）。 */
type InstKind = "plugin" | "skill" | "connector" | "microapp";

interface Row {
  key: string;
  kind: InstKind;
  /** 插件用名称做标识；技能/连接器同时持有数据库 id；微应用为 appId */
  name: string;
  dbId?: number;
  displayName: string;
  description: string;
  enabled: boolean;
  /** 来源键（用于分组标题） */
  source: string;
  /** plan-284-1450：安装时保存的市场图标（已安装列表复用市场视觉） */
  iconUrl?: string;
  /** 本机落盘路径 / 连接地址，详情里展示 */
  path?: string;
  /** 外置微应用（plan-external-microapps）：清单由主进程扫目录得到，不在后端库里。
   *  不提供卸载（目录是用户自己的，误删代价太高）。 */
  external?: boolean;
  /** 外置微应用的进程**正在运行**（主进程 statusOf 的 state === "running"）。
   *  只有运行时操作区才出现「停止进程」图标；未运行不渲染，不留点不动的死按钮。 */
  running?: boolean;
}

/** 从安装元数据取市场图标地址（仅接受 https，与市场页同口径） */
function marketIconOf(meta?: Record<string, unknown> | null): string {
  const url = String((meta || {}).market_icon_url || "");
  return url.startsWith("https://") ? url : "";
}

/** 已安装条目图标：优先复用市场图标，缺失或加载失败回退首字母色块（与市场页一致） */
function InstIcon({ name, displayName, iconUrl, size = 28 }: {
  name: string; displayName: string; iconUrl?: string; size?: number;
}) {
  const [failed, setFailed] = useState(false);
  const style = { width: size, height: size };
  if (iconUrl && !failed) {
    return (
      <img
        className="inst-icon-img"
        style={style}
        src={iconUrl}
        alt=""
        loading="lazy"
        onError={() => setFailed(true)}
      />
    );
  }
  return (
    <span className="inst-icon" data-tone={toneOf(name)} style={style}>
      {displayName.trim().slice(0, 1).toUpperCase()}
    </span>
  );
}

const KIND_META: Record<InstKind, { label: string; icon: React.ReactNode }> = {
  plugin: { label: "插件", icon: <IconBox size={13} /> },
  skill: { label: "技能", icon: <IconZap size={13} /> },
  connector: { label: "连接器", icon: <IconPlug size={13} /> },
  // plan-693-2868（D1）：第四类。图标用拼图（和「拓展」语义一致），与前三类的方块/闪电/插头区分开
  microapp: { label: "微应用", icon: <IconPuzzle size={13} /> },
};

/** 来源键 → 分组标题（plan-41-225：一张表说了算——
 *  此前插件用 marketplaceName、技能用 source，同源内容被拆到不同组，用户看不懂分组规则）。 */
const SOURCE_LABEL: Record<string, string> = {
  qoder: "Qoder 市场",
  // 各外部工具扫描来的技能统一归入「本机扫描」（用户视角：都是从本机其他工具扫到的）
  claude: "本机扫描",
  codex: "本机扫描",
  codebuddy: "本机扫描",
  cursor: "本机扫描",
  trae: "本机扫描",
  chatcoder: "本机扫描",
  builtin: "内置",
  custom: "手动添加",
  manual: "手动添加",
  repo: "技能仓库",
  plugin: "插件贡献",
  local: "本机安装",
  installed: "本机安装",
  // plan-693-2868（P4）：微应用的 `.origin.json` 两种来源（§6.1）
  import: "本地导入",
  community: "社区",
};

function notify(msg: string) { useChatStore.setState({ error: msg }); }

/** plan-537-2262 S2：Promise.allSettled 的 reason 类型未知，统一转成可读短文案用于失败态 */
function reasonText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? "未知错误");
  return raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
}

export { InstIcon, KIND_META, SOURCE_LABEL, marketIconOf, notify, reasonText };
export type { InstKind, Row };
