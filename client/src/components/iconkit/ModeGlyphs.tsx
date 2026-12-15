/** plan-20261213-1：保留各入口的动效类名，导航与消息、输入区共享线稿。 */
import { IconGlyph } from "../icons";

type P = { size?: number };

/** 智能体：自主读写的执行主体 */
export function MgAgent({ size = 16 }: P) {
  return <IconGlyph glyph="robot" name="mg-agent" size={size} />;
}
/** 工作流：多个步骤节点串接成流水线 */
export function MgWorkflow({ size = 16 }: P) {
  return <IconGlyph glyph="partition" name="mg-workflow" size={size} />;
}
/** 计划：先出方案再动手 */
export function MgPlan({ size = 16 }: P) {
  return <IconGlyph glyph="profile" name="mg-plan" size={size} />;
}
/** 只读：只读不改 */
export function MgReadonly({ size = 16 }: P) {
  return <IconGlyph glyph="eye" name="mg-readonly" size={size} />;
}
/** 目标：同心靶心 */
export function MgGoal({ size = 16 }: P) {
  return <IconGlyph glyph="aim" name="mg-goal" size={size} />;
}

/** 每次询问：带问号的圆形提示（对应「每次都要问」的语义） */
export function MgAsk({ size = 16 }: P) {
  return <IconGlyph glyph="questionCircle" name="mg-ask" size={size} />;
}
/** 自动审批：闪电表示「不再逐条拦」 */
export function MgAuto({ size = 16 }: P) {
  return <IconGlyph glyph="thunderbolt" name="mg-auto" size={size} />;
}
/** 完全访问：已打开的锁（危险色由宿主 .is-danger 提供，本文件不写颜色） */
export function MgFull({ size = 16 }: P) {
  return <IconGlyph glyph="unlock" name="mg-full" size={size} />;
}
