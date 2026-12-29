import {computed,type Ref} from "vue";
import type {NativeScope} from "../../native/scope";
import {attachmentCapability} from "../../native/profile";
import {composerIcons as ICONS} from "./composerIcons";
/** 输入区展示文案统一依赖语言/可用能力；不发起上传、菜单操作或授权。 */
export function useComposerLabels(scope:NativeScope,txtNotice:Readonly<Ref<string|null|undefined>>,en:Readonly<Ref<boolean>>){
const txtStatus = computed(() => {
  switch (txtNotice.value) {
    case "attached":
      return en.value
        ? "TXT staged locally. Add a message outside Plan mode before sending."
        : "TXT 已在本地暂存。请在非计划模式下输入说明，再单独点击发送。";
    case "attached_with_text":
      return en.value
        ? "TXT staged locally without changing your draft text."
        : "TXT 已在本地暂存，未改动当前草稿文字。";
    case "not_staged":
      return en.value
        ? "Could not stage a TXT. Your draft text was not changed."
        : "未能暂存 TXT，未改动当前草稿文字。";
    case "unavailable":
      return en.value
        ? "Local TXT attachment staging is not enabled in this workspace; pasted text kept in draft."
        : (scope.profile?.release ? "当前工作区未启用本地 TXT 转存，长文本已保留在原草稿中。" : "当前独立工作区未启用本地 TXT 转存，长文本已保留在原草稿中。");
    default:
      return "";
  }
});

const attachCap = computed(() => attachmentCapability(scope));
const attachmentsAvailable = computed(() => attachCap.value === "ordinary" || attachCap.value === "isolated-text");
const attachLabel = computed(() => {
  if (attachCap.value === "unknown") return en.value ? "Attachment capability unavailable or loading" : "正在确认或未取得附件能力";
  if (!attachmentsAvailable.value) return en.value ? (scope.profile?.release ? "Attachments unavailable" : "Attachments unavailable in isolated workspace") : (scope.profile?.release ? "当前工作区未启用附件" : "当前独立工作区未启用附件");
  return en.value ? "Attach files" : "添加附件";
});
const attachHint = computed(() => {
  if (attachCap.value === "unknown") {
    return en.value
      ? "Workspace capabilities are still loading or unconfirmed; plain text remains available."
      : "正在等待或未取得工作区能力握手，暂不可使用附件；可直接发送纯文本。";
  }
  if (!attachmentsAvailable.value) {
    return en.value
      ? (scope.profile?.release ? "Attachments and multimodal uploads are disabled." : "Attachments and multimodal uploads are disabled in this isolated workspace.")
      : (scope.profile?.release ? "当前工作区未启用文本与图片附件；可直接发送文字。" : "当前独立工作区未启用文本与图片附件；可直接发送文字。");
  }
  if (scope.profile?.imageUploads) return en.value?"Attach images or UTF-8 text, up to four files":"添加图片或文本，最多 4 份。支持 PNG、JPEG、WebP、TXT、Markdown、CSV、TSV。";
  if (attachCap.value === "isolated-text") {
    return en.value
      ? "Attach UTF-8 text files (.txt/.md/.csv/.tsv, up to 4 files / 128 KiB)"
      : "添加本地文本附件（.txt/.md/.csv/.tsv，最多 4 份，合计 128 KiB）";
  }
  return en.value ? "Attach files" : "添加附件";
});

const modeItems = computed(() => [
  {
    key: "agent" as const,
    icon: ICONS.agent,
    label: en.value ? "Agent" : "智能体",
    desc: en.value ? "Read and write files autonomously" : "自主读写文件并执行任务",
    kbd: "Shift+Tab",
  },
  {
    key: "plan" as const,
    icon: ICONS.plan,
    label: en.value ? "Plan" : "计划",
    desc: en.value ? "Draft a plan before making edits" : "先出方案，确认后再动手",
  },
  {
    key: "readonly" as const,
    icon: ICONS.readonly,
    label: en.value ? "Read only" : "只读",
    desc: en.value ? "Inspect without modifying files" : "仅查看与分析，不修改文件",
  },
]);
  return {txtStatus,attachCap,attachLabel,attachmentsAvailable,attachHint,modeItems};
}
