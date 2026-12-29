import { expect, it, vi } from "vitest";
import {
  createMemoryVersionStore, createProtocolResolver, createVersionedGuard, runWithExpectedVersion,
  VersionConflictError, type VersionStore,
} from "../src/server/index.js";
import { mcpFixtures } from "../src/testing/index.js";

it("serializes competing replies across guards sharing a store, independently per target", async () => {
  const store = createMemoryVersionStore();
  const ui = createVersionedGuard(store);
  const agent = createVersionedGuard(store);
  const first = await ui.currentVersion("a");
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const mutate = vi.fn(async () => { await waiting; return "approved"; });
  const replies = Promise.allSettled([ui.run("a", first, mutate), agent.run("a", first, mutate)]);
  await expect(agent.run("b", first, () => 7)).resolves.toEqual({ result: 7, version: "1" });
  expect(mutate).toHaveBeenCalledOnce();
  expect(await ui.currentVersion("a")).toBe(first);
  finish();
  const [winner, loser] = await replies;
  expect(winner).toEqual({ status: "fulfilled", value: { result: "approved", version: "1" } });
  expect(loser).toMatchObject({ status: "rejected", reason: {
    status: 409, code: "version_conflict", expectedVersion: first, currentVersion: "1", refreshRequired: true,
  } });
  expect(await agent.currentVersion("a")).toBe("1");
  await runWithExpectedVersion(store, "a", "1", () => "next");
  await expect(ui.run("a", first, mutate)).rejects.toBeInstanceOf(VersionConflictError);
  expect(await ui.currentVersion("a")).toBe("2");
  expect(mutate).toHaveBeenCalledOnce();
});

it("releases the target without consuming a version when the mutation fails", async () => {
  const guard = createVersionedGuard();
  const fail = guard.run("key", "0", () => { throw new Error("aborted"); });
  const retry = guard.run("key", "0", () => true);
  await expect(fail).rejects.toThrow("aborted");
  await expect(retry).resolves.toEqual({ result: true, version: "1" });
});

it("checks opaque store versions inside the transaction, before invoking the mutation", async () => {
  const store: VersionStore = {
    currentVersion: async () => "old",
    transact: async (_, attempt) => attempt("new", "future"),
  };
  const guard = createVersionedGuard(store);
  const mutate = vi.fn(() => 1);
  await expect(guard.run("a", "old", mutate)).rejects.toMatchObject({ currentVersion: "new" });
  expect(mutate).not.toHaveBeenCalled();
  await expect(guard.run("a", "new", mutate)).resolves.toEqual({ result: 1, version: "future" });
});

it("exposes only the current tool request's version in both MCP protocol modes", () => {
  const resolve = createProtocolResolver();
  resolve(mcpFixtures.initialize);
  const method = "tools/call";
  for (const meta of [{}, mcpFixtures.call.params._meta]) {
    const call = (expectedVersion: unknown) => resolve({ method, params: { _meta: { ...meta, expectedVersion } } });
    expect(call("v2").expectedVersion).toBe("v2");
    expect(() => call("*")).toThrow(TypeError);
    expect(() => call(3)).toThrow(TypeError);
    expect(resolve({ method, params: { _meta: meta } })).not.toHaveProperty("expectedVersion");
  }
});
