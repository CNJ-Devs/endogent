import { describe, expect, it, vi } from "vitest";
import { TASKS_EXTENSION } from "../src/contracts/index.js";
import {
  createProgressReporter, createProtocolResolver, isolateStdio, taskHooksFor, type TaskHooks,
} from "../src/server/index.js";
import { mcpFixtures } from "../src/testing/index.js";

describe("progress notifications", () => {
  it.each([0, "", "work"])("preserves token %j and stops on completion", async token => {
    const notify = vi.fn();
    const reporter = createProgressReporter(token, notify);
    await reporter.report({ progress: 0 });
    await reporter.report({ progress: 0.5, total: 1, message: "Half way" });
    reporter.close();
    await reporter.report({ progress: 1 });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenNthCalledWith(1, {
      jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: 0 },
    });
    expect(notify).toHaveBeenLastCalledWith({
      jsonrpc: "2.0", method: "notifications/progress",
      params: { progressToken: token, progress: 0.5, total: 1, message: "Half way" },
    });
  });

  it("does not fabricate a token", async () => {
    const notify = vi.fn();
    await createProgressReporter(undefined, notify).report({ progress: 1 });
    expect(notify).not.toHaveBeenCalled();
    expect(() => createProgressReporter(1.5, notify)).toThrow(TypeError);
  });

  it("rejects non-increasing or non-finite updates and propagates transport failures", async () => {
    const notify = vi.fn();
    const reporter = createProgressReporter("token", notify);
    await reporter.report({ progress: 2 });
    for (const progress of [2, 1, Infinity, NaN]) {
      await expect(reporter.report({ progress })).rejects.toThrow(RangeError);
    }
    await expect(reporter.report({ progress: 3, total: NaN })).rejects.toThrow(RangeError);
    notify.mockRejectedValueOnce(new Error("closed"));
    await expect(reporter.report({ progress: 3 })).rejects.toThrow("closed");
    expect(notify).toHaveBeenCalledTimes(2);
  });
});

it("exposes application-owned task hooks only on requests with the negotiated extension", () => {
  const hooks: TaskHooks = {
    create: vi.fn(), "tasks/get": vi.fn(), "tasks/cancel": vi.fn(), "tasks/update": vi.fn(),
  };
  const resolve = createProtocolResolver();
  const current = resolve(mcpFixtures.discover);
  expect(taskHooksFor(current, hooks)).toBe(hooks);
  expect(taskHooksFor(resolve(mcpFixtures.call), hooks)).toBeUndefined();
  expect(taskHooksFor({ ...current, capabilities: { [TASKS_EXTENSION]: true } }, hooks)).toBeUndefined();
  const invalidSettings = JSON.parse(`{"extensions":{"${TASKS_EXTENSION}":true}}`);
  expect(taskHooksFor({ ...current, capabilities: invalidSettings }, hooks)).toBeUndefined();
  expect(taskHooksFor({ ...resolve(mcpFixtures.initialize), capabilities: current.capabilities }, hooks)).toBeUndefined();
  expect(hooks.create).not.toHaveBeenCalled();
});

it("keeps raw protocol output available and restores nested console isolation", () => {
  const original = globalThis.console;
  const write = process.stdout.write;
  const restore = isolateStdio();
  try {
    const outer = globalThis.console;
    expect(outer).not.toBe(original);
    const restoreInner = isolateStdio();
    restoreInner();
    expect(globalThis.console).toBe(outer);
    expect(process.stdout.write).toBe(write);
  } finally {
    restore();
  }
  expect(globalThis.console).toBe(original);
});

it("restores the built-in and global console only after the last release", async () => {
  const builtin = await import("node:console");
  const original = globalThis.console;
  const info = builtin.info;
  const releaseA = isolateStdio();
  const releaseB = isolateStdio();
  try {
    releaseA();
    releaseA();
    expect(globalThis.console).not.toBe(original);
    expect(builtin.info).not.toBe(info);
  } finally {
    releaseB();
  }
  expect(globalThis.console).toBe(original);
  expect(builtin.info).toBe(info);
});
