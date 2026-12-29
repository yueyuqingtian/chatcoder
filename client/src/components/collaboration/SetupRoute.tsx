/** plan-20261216-letterpress：路线本身解释成员怎样合作，不把图标当作单独的状态通道。 */
import { Button } from "../ui";
import type { CollabMode } from "./model";

const routes: Array<[CollabMode, string, string, string]> = [
  ["relay", "顺序接力", "先执行，再交给下一位复核", "M6 12h9m6 0h10m-4-4 4 4-4 4"],
  ["parallel", "并行对照", "独立作答，比较不同方案", "M7 12h4q3 0 3-4t4-4h12M11 12q3 0 3 4t4 4h12"],
  ["orchestrated", "规划编排", "按角色拆解，分工后汇总", "M7 12h8m1-8v16m0-16h14M16 12h14M16 20h14"],
];

function Branch({ mode, path }: { mode: CollabMode; path: string }) {
  const tips = mode === "relay" ? [12] : mode === "parallel" ? [4, 20] : [4, 12, 20];
  return (
    <svg width="36" height="24" viewBox="0 0 36 24" focusable="false" aria-hidden="true"
      fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
      <path d={path} pathLength={1} />
      <circle cx="4" cy="12" r="2.6" />
      {mode === "relay" ? <circle cx="18" cy="12" r="2.6" /> :
        tips.map((y) => <circle key={y} cx="32" cy={y} r="2.4" />)}
    </svg>
  );
}

export function SetupRoute({ mode, choose }: { mode: CollabMode; choose: (mode: CollabMode) => void }) {
  return (
    <div className="co-route-choice" role="group" aria-label="协作方式">
      {routes.map(([key, title, detail, path]) => (
        <Button key={key} type="button" block variant="outline" aria-label={title}
          aria-pressed={key === mode} onClick={() => choose(key)}>
          <span className="co-route-label"><Branch mode={key} path={path} /><b>{title}</b></span>
          <small>{detail}</small>
        </Button>
      ))}
    </div>
  );
}
