import { EventEmitter } from "node:events";

// 只在任务或会话元数据变化时发出通知。
export const activityChanges = new EventEmitter();
