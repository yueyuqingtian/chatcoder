/** 独立延迟入口。返回组件定义，不在异步闭包捕获旧的会话或布局。 */
import { SessionToolCard } from "../components/chat/toolcard/SessionToolCard";
export function toolView() { return SessionToolCard; }
