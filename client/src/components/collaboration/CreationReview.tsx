/** plan-20261216-letterpress：创建回执不确定时只核对，不自动重发或替用户挑选房间。 */
import { nativeLaunch, SetupReview } from "../../plugins/LaunchPort";
import { useRef, useState } from "react";
import { Button } from "../ui";
import { names, titleOf } from "./model";
import { resembles, type CreationCheck } from "./creationCheck";
import { useBot } from "./store";

export function CreationReview({ request, dismiss }: { request: CreationCheck; dismiss: () => void }) {
  const reload = useBot((s) => s.reload);
  const go = useBot((s) => s.go);
  const rooms = useBot((s) => s.rooms);
  const [state, setState] = useState<"idle" | "checking" | "error" | "checked">("idle");
  const candidates = rooms.filter((r) =>
    r.project === request.project && !r.archived &&
    (request.accepted ? r.id === request.accepted : !request.seen.has(r.id)));
  const accepted = Boolean(request.accepted);

  const checking = useRef(false);
  async function check() {
    if (checking.current || state === "checking") return;
    checking.current = true;
    setState("checking");
    try {
      setState(await reload() ? "checked" : "error");
    } catch {
      setState("error");
    } finally {
      checking.current = false;
    }
  }

  function open(id: number) {
    if (state !== "checked" || checking.current) return;
    const current = useBot.getState().rooms.find((r) =>
      r.id === id && r.project === request.project && !r.archived);
    if (!current || !candidates.some((r) => r.id === id)) {
      setState("error");
      return;
    }
    go(current.id, current.project);
  }

  if(nativeLaunch)return <SetupReview model={{
    accepted, title:request.title, state, check:()=>void check(), dismiss,
    candidates:state==="checked"?candidates.map(room=>({
      id:room.id, title:titleOf(room), members:room.members.map(m=>names[m.agent]).join(" / "),
      like:resembles(request,room),
    })):[],
    open,
  }}/>;
  return (
    <section className="co-create-review" aria-label="核对会话">
      <div role="alert">
        <strong>{accepted ? "会话已创建，请核对列表。" : "未收到明确的创建结果。"}</strong>
        <p>{request.title && <>「{request.title}」</>}{accepted
          ? "当前表单已保留，请勿重复创建。"
          : "会话可能已经创建。先核对该项目的新会话，避免重复。"}</p>
      </div>
      <div className="co-row">
        <Button size="sm" variant="outline" disabled={state === "checking"} loading={state === "checking"}
          onClick={() => void check()}>{state === "idle" ? "核对会话列表" : "刷新会话列表"}</Button>
        {state === "checked" && <Button size="sm" variant="ghost" onClick={dismiss}>
          {accepted ? "保留表单，另建会话" : "已核对，返回表单"}
        </Button>}
      </div>
      <div role="status">
        {state === "checking" && "正在读取项目会话…"}
        {state === "error" && "暂时无法核对，请稍后刷新。未重新提交。"}
        {state === "checked" && (!candidates.length
          ? "列表暂未显示相应会话，稍后可再次刷新。"
          : accepted ? "已找到创建的会话。" : "以下是新出现的会话，请核对后再打开。")}
      </div>
      {state === "checked" && candidates.map((r) => (
        <div className="co-row" key={r.id}>
          <span>
            <b>{titleOf(r)}</b> · {r.members.map((m) => names[m.agent]).join(" / ")}
            {!accepted && <small>{resembles(request, r) ? "与本次配置相符" : "其他新会话，请核对"}</small>}
          </span>
          <Button size="sm" variant="outline" aria-label={"打开 " + titleOf(r)}
            onClick={() => open(r.id)}>打开会话</Button>
        </div>
      ))}
    </section>
  );
}
