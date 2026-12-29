import { STATELESS_VERSION, TASKS_EXTENSION, type Metadata } from "../contracts/index.js";
import { isRecord, type ProtocolContext } from "./protocol.js";

export interface Progress {
  progress: number;
  total?: number;
  message?: string;
}

export interface ProgressNotification {
  jsonrpc: "2.0";
  method: "notifications/progress";
  params: Progress & { progressToken: string | number };
}

export function createProgressReporter(
  progressToken: string | number | undefined,
  notify: (notification: ProgressNotification) => void | Promise<void>,
) {
  if (progressToken !== undefined && typeof progressToken !== "string" && !Number.isInteger(progressToken)) {
    throw new TypeError("Expected a string or integer progress token");
  }
  let last = -Infinity;
  let closed = false;
  return {
    async report({ progress, total, message }: Progress): Promise<void> {
      if (closed || progressToken === undefined) return;
      if (!Number.isFinite(progress) || progress <= last || (total !== undefined && !Number.isFinite(total))) {
        throw new RangeError("Expected finite, increasing progress and a finite total");
      }
      last = progress;
      await notify({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken, progress,
          ...(total !== undefined && { total }),
          ...(message !== undefined && { message }),
        },
      });
    },
    close() { closed = true; },
  };
}

export interface Task {
  taskId: string;
  status: "working" | "input_required" | "completed" | "cancelled" | "failed";
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
}

export type TaskDetail = Task & (
  | { status: "working" | "cancelled" }
  | { status: "input_required"; inputRequests: Metadata }
  | { status: "completed"; result: Metadata }
  | { status: "failed"; error: { code: number; message: string; data?: unknown } }
);

/** The application owns authorization and durable state. Resolve create only when get can find the task. */
export interface TaskHooks {
  create(params: Metadata): Promise<Task & { resultType: "task" }>;
  "tasks/get"(params: { taskId: string }): Promise<TaskDetail & { resultType: "complete" }>;
  "tasks/update"(params: { taskId: string; inputResponses: Metadata }): Promise<{ resultType: "complete" }>;
  "tasks/cancel"(params: { taskId: string }): Promise<{ resultType: "complete" }>;
}

export function taskHooksFor(context: ProtocolContext, hooks: TaskHooks): TaskHooks | undefined {
  const { extensions } = context.capabilities;
  if (context.protocolVersion === STATELESS_VERSION && isRecord(extensions) &&
      Object.hasOwn(extensions, TASKS_EXTENSION) && isRecord(extensions[TASKS_EXTENSION])) return hooks;
  return undefined;
}
