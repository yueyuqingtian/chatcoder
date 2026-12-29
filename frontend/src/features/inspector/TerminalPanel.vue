<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { api } from "../../../../client/src/api/client";
import type { NativeScope } from "../../native/scope";
import type { TabKey } from "../../panels/Hub";
import type { Destination, Launch } from "../../native-inspector/link";
import { motion } from "../../core-plugins/motion";
import { getPtyPort } from "../../ports/hostPort";
import TerminalSurface from "./TerminalSurface.vue";

const props = defineProps<{
  scope: NativeScope;
  kind: TabKey;
  owner: { sessionId: number | null; projectId: number | null };
  visible?: boolean;
  cwd?: string;
  request?: Destination;
  launch: Launch;
}>();

// plan-ui05-1 跟随主题世界的正文、光标和原终端 ANSI 配色。
function resolveTheme() {
  const root = document.documentElement;
  const dark = root.dataset.theme === "dark";
  const style = getComputedStyle(root);
  const readCssVar = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  return {
        background: readCssVar("--color-terminal-bg", dark ? "#1c1c1c" : "#fafafa"),
        foreground: readCssVar("--color-terminal-fg", dark ? "#ececec" : "#1f1f1f"),
        cursor: readCssVar("--color-terminal-cursor", dark ? "#e8e8e8" : "#262626"),
        cursorAccent: readCssVar("--color-terminal-cursor-accent", dark ? "#1c1c1c" : "#ffffff"),
        selectionBackground: dark ? "rgba(255,255,255,0.18)" : "rgba(0,0,0,0.14)",
        black: "#282828", red: "#e06c75", green: "#98c379", yellow: "#d19a66",
        blue: "#61afef", magenta: "#c678dd", cyan: "#56b6c2", white: "#d0d0d0",
        brightBlack: "#6e6e6e", brightRed: "#e06c75", brightGreen: "#98c379",
        brightYellow: "#d19a66", brightBlue: "#61afef", brightMagenta: "#c678dd",
        brightCyan: "#56b6c2", brightWhite: "#ffffff",
      };
}

function resolveFont(name?: string) {
  const family = name?.replace(/["\\]/g, "").trim() || "JetBrains Mono";
  return `"${family}", "Cascadia Code", Consolas, "Courier New", monospace`;
}

function resolveSize() {
  const n = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--ui-font-size"));
  return Number.isFinite(n) ? Math.max(11, Math.min(18, n)) : 14;
}

const pty = getPtyPort();

const ready = computed(() => pty.available);
const hasValidProject = computed(() => {
  const pid = props.owner.projectId;
  return pid != null && !!props.cwd && props.scope.projects.some((p) => p.id === pid && !p.archived && p.path === props.cwd);
});
const denied = ref<string | null>(null);
const error = ref<string | null>(null);

let host: HTMLElement | null = null;
let closed = false;
let busy = false;
let ptyId: number | undefined;
const cleanups: Array<() => void> = [];
let fitNow: (() => void) | undefined;

function attach(el: unknown) {
  host = el instanceof HTMLElement ? el : null;
}

function dispose() {
  const pid = ptyId;
  ptyId = undefined;
  cleanups.splice(0).reverse().forEach((fn) => fn());
  if (pid !== undefined) pty.kill(pid);
}

// 启动与退出均按实例 ID 严格隔离；卸载期间迟到的 ptySpawn 回执会立刻回收进程避免泄露。
async function start() {
  if (closed || busy || !pty.available) return;
  if (!hasValidProject.value) {
    dispose();
    denied.value = "未绑定可用的项目目录，终端不可用。";
    return;
  }
  if (!host) return;
  busy = true;
  denied.value = null;
  error.value = null;
  try {
    const config = await api.getGlobalSettings().catch(() => undefined);
    if (closed || !host) return;
    const term = new Terminal({
      fontFamily: resolveFont(config?.terminal_font),
      fontSize: resolveSize(),
      lineHeight: 1.2,
      cursorBlink: true,
      convertEol: true,
      scrollback: 5000,
      theme: resolveTheme(),
    });
    const themeObs = new MutationObserver(() => {
      term.options.theme = resolveTheme();
    });
    themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme","data-world","style"] });
    cleanups.push(() => themeObs.disconnect());
    cleanups.push(() => term.dispose());
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    if (host.clientWidth && host.clientHeight) fit.fit();
    // plan-20261218-w08: 先挂事件监听再发起 ptySpawn，缓冲 spawn 返回前到达的早到输出/退出，防止丢失首屏或瞬退事件。
    const earlyData = new Map<number, string[]>();
    const earlyExit = new Map<number, number>();
    const offData = pty.onData((which, text) => {
      if (ptyId === which) term.write(text);
      else if (ptyId === undefined) {
        const list = earlyData.get(which);
        if (list) list.push(text);
        else earlyData.set(which, [text]);
      }
    });
    const offExit = pty.onExit((which, code) => {
      if (ptyId === which) {
        ptyId = undefined;
        error.value = `进程已退出 (${code})`;
        dispose();
      } else if (ptyId === undefined && !earlyExit.has(which)) {
        earlyExit.set(which, code);
      }
    });
    cleanups.push(() => {
      offData();
      offExit();
      earlyData.clear();
      earlyExit.clear();
    });
    const result = await pty.spawn({
      cwd: props.cwd,
      cols: term.cols,
      rows: term.rows,
      shell: config?.terminal_shell === "auto" ? undefined : config?.terminal_shell,
    });
    if (result.error || !Number.isSafeInteger(result.id) || result.id < 0) {
      const reason = typeof result.error === "string" && result.error.trim() ? result.error.trim() : "请检查终端设置";
      if (/终端不可用|尚未验证|不属于当前工作台|权限/.test(reason)) {
        dispose();
        if (!closed) denied.value = reason;
        return;
      }
      throw new Error(reason);
    }
    if (closed || !hasValidProject.value) {
      pty.kill(result.id);
      return;
    }
    ptyId = result.id;
    const queued = earlyData.get(result.id);
    earlyData.clear();
    if (queued?.length) {
      for (const chunk of queued) term.write(chunk);
    }
    if (earlyExit.has(result.id)) {
      const code = earlyExit.get(result.id);
      earlyExit.clear();
      ptyId = undefined;
      error.value = `进程已退出 (${code})`;
      dispose();
      return;
    }
    earlyExit.clear();
    const input = term.onData((text) => {
      if (ptyId !== undefined) pty.write(ptyId, text);
    });
    cleanups.push(() => {
      input.dispose();
    });
    let frame = 0;
    let lastShape = "";
    let needsFit = false;
    const moving = () => motion.isActive() || document.body.classList.contains("panel-dragging") || document.body.classList.contains("panel-animating");
    let dirtyFont = "";
    function schedule() {
      if (!props.visible || closed) return;
      needsFit = true;
      if (frame || moving()) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (moving() || !props.visible || !host?.clientWidth || !host.clientHeight || ptyId === undefined) return;
        needsFit = false;
        if (dirtyFont) {
          term.options.fontFamily = dirtyFont;
          dirtyFont = "";
        }
        if (term.options.fontSize !== resolveSize()) term.options.fontSize = resolveSize();
        try { fit.fit(); } catch { return; }
        const shape = `${term.cols}x${term.rows}`;
        if (shape !== lastShape) {
          pty.resize(ptyId, term.cols, term.rows);
          lastShape = shape;
        }
      });
    }
    function onFont(e: Event) {
      const name = (e as CustomEvent).detail?.terminalFont;
      if (typeof name === "string") {
        dirtyFont = resolveFont(name);
        schedule();
      }
    }
    const initialFont=term.options.fontFamily;
    void document.fonts?.load(`${term.options.fontSize}px ${initialFont?.split(",")[0]}`).then(()=>{
      if(closed||fitNow!==schedule||dirtyFont||term.options.fontFamily!==initialFont)return;
      dirtyFont=initialFont||resolveFont();
      schedule();
    }).catch(()=>{ /* plan-ui05-1 自定义字体缺失时保留系统回退。 */ });
    // plan-ui06-1 拖栏和窗口缩放时只记录尺寸失效，等容器布局稳定后再重排终端历史。
    let settle = 0;
    function settled() {
      if (!needsFit || settle || closed || !props.visible || moving()) return;
      settle = requestAnimationFrame(() => {
        settle = 0;
        if (needsFit) schedule();
      });
    }
    const unsubscribe = motion.subscribe(active => { if (!active) settled(); });
    window.addEventListener("chatcoder:panel-drag-end", settled);
    const resize = new ResizeObserver(schedule);
    resize.observe(host);
    fitNow = schedule;
    window.addEventListener("chatcoder:global-settings", onFont);
    window.addEventListener("chatcoder:font-size", schedule);
    cleanups.push(() => {
      resize.disconnect();
      unsubscribe();
      window.removeEventListener("chatcoder:panel-drag-end", settled);
      cancelAnimationFrame(settle);
      cancelAnimationFrame(frame);
      fitNow = undefined;
      window.removeEventListener("chatcoder:global-settings", onFont);
      window.removeEventListener("chatcoder:font-size", schedule);
    });
    schedule();
  } catch (err) {
    dispose();
    if (!closed) {
      const reason = err instanceof Error && err.message.trim() ? err.message.trim() : "请检查终端设置";
      error.value = reason;
    }
  } finally {
    busy = false;
  }
}

watch(hasValidProject, (valid) => {
  if (!valid) {
    dispose();
    denied.value = "所属项目已不可用，终端已关闭。";
  } else if (denied.value === "所属项目已不可用，终端已关闭。" || denied.value === "未绑定可用的项目目录，终端不可用。") {
    denied.value = null;
    if (props.visible && !error.value) void nextTick(() => start());
  }
});

watch(
  () => props.visible,
  (visible) => {
    if (!visible) return;
    void nextTick(() => {
      if (fitNow) fitNow();
      else if (!error.value && !denied.value) void start();
    });
  },
);

onMounted(() => {
  window.addEventListener("pagehide", dispose);
  if (props.visible) void start();
});

onBeforeUnmount(() => {
  window.removeEventListener("pagehide", dispose);
  closed = true;
  dispose();
});
</script>

<template>
  <div class="wb-native">
    <TerminalSurface :ready="ready" :denied="denied" :error="error" :attach="attach" :retry="start" />
  </div>
</template>
