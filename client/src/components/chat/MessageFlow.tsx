import { useScoped } from "./convoScope";
import { type MessageStreamProps } from "./MessageFlow.shared";
import { SubagentMessageFlow } from "./MessageFlow.thread";
import { MainMessageFlow } from "./MessageFlow.primary";

/** 统一对外组件：根据 props.source 分流。 */
export function MessageFlow(props: MessageStreamProps) {
  const sessionId = useScoped("currentSessionId");
  if (props.source === "subagent") {
    return (
      <SubagentMessageFlow key={`${sessionId}:${props.threadId}`}
        threadId={props.threadId}
        actions={props.features?.actions ?? "copy-only"}
        visible={props.visible !== false}
        className={props.className}
      />
    );
  }
  return (
    <MainMessageFlow key={sessionId}
      visible={props.visible !== false}
      actions={props.features?.actions ?? "full"}
      suggestionCard={props.features?.suggestionCard ?? true}
      jumpDots={props.features?.jumpDots ?? true}
      /* plan-549-2281（第7项）：这里**不要**无条件把 props.scrollTarget 传下去。
       *  props 上没传时它是 undefined，而不是 null——传给 MainMessageFlow 会盖掉
       *  「props 未指定就回落到 store」的语义（见那边的 effectiveScrollTarget）。
       *  显式写了才透传，否则留在 undefined 让主消息流自己订阅 store。 */
      scrollTarget={props.scrollTarget}
      clearScrollTarget={props.clearScrollTarget}
      className={props.className}
      emptyText={props.emptyText}
    />
  );
}

export { type MessageStreamProps } from "./MessageFlow.shared";
