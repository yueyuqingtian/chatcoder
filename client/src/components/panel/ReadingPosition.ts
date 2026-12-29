import { createContext } from "react";

/** 协作工作台仅记本次选项的两个数值，不跨房间、文件或会话。 */
export type ReadingSpot = {
  roomId: number;
  projectId: number;
  path: string;
  view?: { scrollTop: number; scrollLeft: number };
};
export const ReadingPosition = createContext<ReadingSpot | null>(null);
