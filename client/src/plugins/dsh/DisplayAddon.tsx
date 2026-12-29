/** 审核过的本机卡片：与工作台共享 React；不会上传数据，也不读取任何会话。 */
import * as React from "react";
import { Button, CardRow } from "../../components/ui";
import {
  DISPLAY_SLOT, SETTINGS_MODULE, reviewedLinker, type ReviewedAddon,
} from "../../../../frontend/src/core/dsh";

interface DisplaySnapshot {
  dark: boolean; motionReduced: boolean; width: number; height: number;
}
export interface DisplayHost {
  read(method: "display.snapshot", signal: AbortSignal): Promise<DisplaySnapshot>;
  lifecycle?(phase: "mounted" | "unmounted"): void;
}
export const DisplayContext = React.createContext<DisplayHost | null>(null);
export const windowDisplay: DisplayHost = {
  async read(method, signal) {
    signal.throwIfAborted();
    if (method !== "display.snapshot") throw new Error("未授予此权限");
    return {
      dark: document.documentElement.dataset.theme === "dark",
      motionReduced: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      width: document.documentElement.clientWidth, height: document.documentElement.clientHeight,
    };
  },
};

export const displayAddon: ReviewedAddon<React.ComponentType> = {
  manifest: {
    name: "@chatcoder/display-card",
    dsh: { client: { platform: "web", inject: [SETTINGS_MODULE] } },
    exports: { "./client": { default: "./lib/client.js", types: "./lib/types/client/index.d.ts" } },
  },
  factory(require) {
    const { useContext, useEffect, useRef, useState } = require("react") as typeof React;
    function DisplayCard() {
      const service = useContext(DisplayContext);
      const [detail, setDetail] = useState("检查当前窗口大小、主题和系统动态效果。");
      const [busy, setBusy] = useState(false);
      const active = useRef<AbortController | null>(null);
      useEffect(() => {
        service?.lifecycle?.("mounted");
        return () => { active.current?.abort(); service?.lifecycle?.("unmounted"); };
      }, [service]);
      async function read() {
        if (!service || busy) return;
        const controller = new AbortController();
        active.current?.abort();
        active.current = controller;
        setBusy(true);
        try {
          const { dark, motionReduced, width, height } = await service.read("display.snapshot", controller.signal);
          if (!controller.signal.aborted)
            setDetail([width + " × " + height, dark ? "深色" : "浅色",
              motionReduced ? "系统已减少动态效果" : "标准动态效果"].join(" · "));
        } catch {
          if (!controller.signal.aborted) setDetail("窗口状态暂不可用，请稍后重试。");
        } finally {
          if (!controller.signal.aborted) setBusy(false);
        }
      }
      return <CardRow title="显示状态" desc={<span aria-live="polite">{detail}</span>}>
        <Button disabled={!service || busy} onClick={() => void read()}>{busy ? "检查中" : "检查显示"}</Button>
      </CardRow>;
    }
    return {
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject(DISPLAY_SLOT, () => ctx.slots.register({
          name: DISPLAY_SLOT, id: "chatcoder.display", order: 20,
        }, DisplayCard));
      },
    };
  },
};

export const linkApproved = reviewedLinker([displayAddon]);
