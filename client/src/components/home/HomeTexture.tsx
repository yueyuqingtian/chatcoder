/** plan-20261216-qa-onboarding：只把世界、主题和忙闲信号交给画布；旧入口共享绘制逻辑。 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { h } from "vue";
import { installGroup } from "../../../../frontend/src/core/plugins";
import {
  canvasStyle, HomeTextureView, mountTexture, type Surface,
} from "../../../../frontend/src/plugins/homeTexture";
import { isBusy, subscribe } from "../../perf/bus";
import { useThemeStore } from "../../store/theme";
import { NaiveHost } from "../ui/NaiveHost";

const entry = installGroup("workbench.home-texture", { canvas: HomeTextureView });
if (import.meta.hot) import.meta.hot.dispose(entry.dispose);
const native = typeof location !== "undefined" && new URLSearchParams(location.search).get("legacy") !== "1";

export function HomeTexture() {
  const ref = useRef<HTMLCanvasElement>(null);
  const world = useThemeStore(s => s.world);
  const theme = useThemeStore(s => s.theme);
  const surface = useMemo<Surface>(() => ({ world, theme, busy: isBusy, subscribe }), [world, theme]);
  useSyncExternalStore(entry.subscribe, entry.version, entry.version);
  const View = native && entry.get("canvas");
  useEffect(() => {
    if (!View && ref.current) return mountTexture(ref.current, surface);
  }, [View, surface]);
  if (View) return <NaiveHost className="wb-pass" node={h(View, { surface })} />;
  return <canvas ref={ref} aria-hidden className="wb-texture-canvas" style={canvasStyle} />;
}
