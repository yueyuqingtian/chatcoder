import { computed } from "vue";
import type { SettingsCatalog } from "../core/host";
import type {NativeScope} from "../native/scope";
import {useRuntime} from "../app/runtime";
// plan-r0108-13：按用户审阅确认的 4 组清晰语义重构设置目录（基础与外观 / 模型与交互 / Agent 与扩展 / 数据与维护）。
const groups={
  basic:["general","appearance","pets","about"],
  models:["models","voice","desktop"],
  agent:["extensions","subagents","workflows","collaboration","memory","rules","hooks","policy"],
  data:["scheduled","usage","index","worktrees","diagnostics","archive","playground"],
};
const groupLabels:Record<string,[string,string]>={
  basic:["基础与外观","General & Appearance"],
  models:["模型与交互","Models & Interaction"],
  agent:["Agent 与扩展","Agents & Extensions"],
  data:["数据与维护","Data & Maintenance"],
};
const keywords:Record<string,string>={
  general:"语言 代理 终端 Shell 字体 搜索 todos reasoning 上下文 脱敏 零宽 关键词",
  appearance:"主题 世界 毛玻璃 布局 全局字号 文字大小 字体 颜色 深度 对比度 侧栏 面板",
  voice:"语音 麦克风 实时对话 播报 朗读 音色 语速 模型 下载 sherpa whisper sensevoice stt tts 打断",
  pets:"宠物 pet petdex 桌面 浮窗 任务 状态 徽标 胶囊",models:"供应商 模型 上下文 多模态 推理",
  desktop:"电脑操控 computer use desktop 截图 uia 无障碍 操作路线 recipe",memory:"记忆 召回 entries",
  extensions:"插件 市场 skill 技能 技能仓库 git 导入 mcp 连接器 外部工具 slot",
  subagents:"子代理 探索 执行 成员 模型 提示词 并发 操控",
  workflows:"工作流 并发 上限 子代理 返工 预算 步骤 运行时",
  collaboration:"协作 多模型 codex antigravity agy 接力 并行 沙盒 权限 上下文",
  rules:"全局规则 项目规则 扫描 命令",hooks:"hook 事件 回调",policy:"命令 审批 allow deny ask",
  scheduled:"cron 定时 自动化 任务",usage:"token 用量 统计 context",index:"索引 符号 codegraph symbol 代码探索",
  worktrees:"worktree 工作树 分支 隔离 合并 git",diagnostics:"健康检查 系统状态 checkpoint",
  archive:"归档 恢复 已删除 archived restore",about:"版本 信息 更新",
  playground:"游乐场 小游戏 嗒嗒 彩蛋 playground",
};
export const settingsOrder=Object.values(groups).flat();
export const active=(s:NativeScope)=>s.route==="archive"?"archive":s.route==="scheduled"?"scheduled":s.settingsTab||"general";
export function catalogFor(s:NativeScope){
  const {render}=useRuntime();
  return computed<SettingsCatalog>(()=>{
      const en=s.language==="en";
      return {
        active:active(s),name:en?"Settings":"设置",placeholder:en?"Find settings":"搜索设置",
        noMatches:en?"No matching settings":"没有匹配的设置",
        back:()=>s.leaveSettings(),backLabel:en?"Back to workspace":"返回工作区",
        backGlyph:"M19 12H5m7-7-7 7 7 7",searchGlyph:"M17 17l4 4M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0",
        groups:Object.entries(groups).map(([id,list])=>({
          id,name:groupLabels[id]?.[en?1:0]??s.t("settingsGroup."+id),
          rows:list.filter(key=>render.view("settings."+key)).map(key=>({id:key,label:s.t("settings.tab."+key),keywords:keywords[key],glyph:"",
            open:()=>s.openSettings(key)})),
        })),
      };
    });
}
