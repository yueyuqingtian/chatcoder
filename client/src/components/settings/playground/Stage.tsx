/** 乐园 3D 舞台（plan-114-452；plan-playground-v2 重构为「舞台 + 玩法」）。
 * 本文件及 three 只经 React.lazy 加载（PlaygroundPanel），不进首屏包。
 *
 * 舞台负责：渲染器（ACES、软阴影、环境反射、雾）、相机（按玩法取景 + 指针视差）、指针 → 地面坐标、
 *          嗒嗒的追随移动、粒子 / 彩纸、得分浮字与头顶量表、生命周期。
 * 玩法（games/<world>.ts）负责：本世界的布景与规则，通过 GameCtx 读写角色、计分、播报。
 * 生命周期：离开页面 / 窗口隐藏 / 滚出视口即停帧；卸载时释放几何、材质、贴图、环境图、渲染器与 canvas。
 * 降级：不支持 WebGL 时回调 onUnsupported；prefers-reduced-motion 下去掉环境动画与粒子，只保留玩法必需动作。 */
import { useEffect, useRef } from "react";
import { startStage } from "./stageRuntime";
import type { Tone } from "./games/types";

export default function Stage({ world, theme, resetKey, onScore, onSay, onInteract, onUnsupported }: {
  world: string;
  theme: string;
  /** 递增即清场重来 */
  resetKey: number;
  /** 得分回传 +n */
  onScore: (n: number) => void;
  /** 顶部播报 */
  onSay: (text: string, tone: Tone) => void;
  /** 第一次有交互时回调一次，供外层淡出起手提示 */
  onInteract: () => void;
  onUnsupported: () => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const popsRef = useRef<HTMLDivElement>(null);
  const meterRef = useRef<HTMLDivElement>(null);
  const cbRef = useRef({ onScore, onSay, onInteract });
  cbRef.current = { onScore, onSay, onInteract };
  const resetRef = useRef<() => void>(() => {});

  useEffect(() => { resetRef.current(); }, [resetKey]);

  useEffect(() => {
    const host = hostRef.current, popsEl = popsRef.current, meterEl = meterRef.current;
    if (!host || !popsEl || !meterEl) return;
    const game = startStage(host,popsEl,meterEl,world,theme,{
      onScore:n=>cbRef.current.onScore(n), onSay:(text,tone)=>cbRef.current.onSay(text,tone),
      onInteract:()=>cbRef.current.onInteract(), onUnsupported,
    });
    if(!game)return;
    resetRef.current=game.reset;
    return ()=>{resetRef.current=()=>{};game.dispose();};
    // 换世界 / 明暗：整场重建（分数在父组件按世界分别记）
  }, [world, theme, onUnsupported]);

  return (
    <div className="pg-host" ref={hostRef}>
      <div className="pg-pops" ref={popsRef} aria-hidden />
      <div className="pg-meter" ref={meterRef} aria-hidden>
        <div className="pg-meter-track"><div className="pg-meter-band" /><div className="pg-meter-needle" /></div>
        <div className="pg-meter-label" />
      </div>
    </div>
  );
}
