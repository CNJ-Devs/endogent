import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyHostCssVariables, createEndogentClient, observeAutoResize, onSurfaceVisible,
  RpcError, VersionConflictError, type HostRequestHandler, type PostMessageOptions, type ViewSize,
} from "../src/client/index.js";
import type { Metadata } from "../src/contracts/index.js";

const targetOrigin = "https://host.example";
const appInfo = { name: "example", version: "1" };
const handshake = {
  protocolVersion: "2026-01-26", hostInfo: appInfo, hostCapabilities: { message: { text: {} } },
  hostContext: { theme: "dark", locale: "es" },
};

function embedded(options: Pick<PostMessageOptions, "targetOrigin">) {
  let listener: Parameters<PostMessageOptions["view"]["addEventListener"]>[1] | undefined;
  const view: PostMessageOptions["view"] = {
    addEventListener(_, cb) { listener = cb; },
    removeEventListener() { listener = undefined; },
  };
  const host = { postMessage: vi.fn() };
  const client = createEndogentClient({ transport: "postMessage", appInfo, view, host, ...options });
  function emit(data: Metadata, origin: string, source: unknown = host) {
    listener?.({ data: { jsonrpc: "2.0", ...data }, origin, source });
  }
  return { client, emit, posts: host.postMessage.mock.calls };
}

function session(init: Metadata = handshake) {
  let listener: Parameters<PostMessageOptions["view"]["addEventListener"]>[1] | undefined;
  const view: PostMessageOptions["view"] = {
    addEventListener(_, cb) { listener = cb; },
    removeEventListener(_, cb) {
      expect(cb).toBe(listener);
      listener = undefined;
    },
  };
  function emit(data: unknown, origin = targetOrigin, source: unknown = host) {
    listener?.({ data, origin, source });
  }
  function reply(id: number, payload: Metadata) {
    emit({ jsonrpc: "2.0", id, ...payload });
  }
  const sent: { method: string; params: Metadata; id: number }[] = [];
  const host = {
    postMessage(message: unknown, origin: string) {
      expect(origin).toBe(targetOrigin);
      const frame = message as typeof sent[number];
      expect(message).toMatchObject({ jsonrpc: "2.0" });
      sent.push(frame);
      if (frame.method === "ui/initialize") reply(frame.id, { result: init });
    },
  };
  const client = createEndogentClient({ transport: "postMessage", appInfo, view, host, targetOrigin, timeoutMs: 500 });
  return { client, sent, emit, reply, host, listening: () => !!listener };
}

afterEach(() => vi.useRealTimers());

describe("host requests", () => {
  it("answers a pinned host before initialization and echoes string and safe integer ids", () => {
    const { client, emit, posts } = embedded({ targetOrigin });
    emit({ method: "ping", id: 0 }, targetOrigin);
    emit({ method: "ping", id: "", params: {} }, targetOrigin);
    emit({ method: "toString", id: Number.MIN_SAFE_INTEGER }, targetOrigin);
    expect(posts).toStrictEqual([
      [{ jsonrpc: "2.0", id: 0, result: {} }, targetOrigin],
      [{ jsonrpc: "2.0", id: "", result: {} }, targetOrigin],
      [{ jsonrpc: "2.0", id: Number.MIN_SAFE_INTEGER, error: { code: -32601, message: "Method not found" } }, targetOrigin],
    ]);
    client.close();
  });

  it.each([targetOrigin, "null"])("only handles requests after locking the host at %s", async origin => {
    const { client, emit, posts } = embedded({ targetOrigin: "*" });
    const handler = vi.fn(() => ({ ok: true }));
    client.onHostRequest("check", handler);
    const initialized = client.initialize();
    const id = posts[0]![0].id;
    const ping = { id, method: "ping" };
    const check = { id: "host", method: "check" };
    const other = origin === "null" ? targetOrigin : "null";
    emit(ping, other);
    emit(check, origin);
    expect(posts).toHaveLength(1);
    emit({ id, result: handshake }, origin);
    await initialized;
    for (const request of [ping, check]) {
      emit(request, other);
      emit(request, origin, {});
    }
    expect(handler).not.toHaveBeenCalled();
    emit(ping, origin);
    emit(check, origin);
    await vi.waitFor(() => expect(posts).toHaveLength(4));
    const target = origin === "null" ? "*" : origin;
    expect(posts.slice(2)).toStrictEqual([
      [{ jsonrpc: "2.0", id, result: {} }, target],
      [{ jsonrpc: "2.0", id: "host", result: { ok: true } }, target],
    ]);
    expect(handler).toHaveBeenCalledExactlyOnceWith({});
    client.close();
  });

  it("silently drops malformed requests before dispatching handlers or built-ins", async () => {
    const { client, emit, posts } = embedded({ targetOrigin });
    const handler = vi.fn(() => ({}));
    client.onHostRequest("custom", handler);
    for (const method of ["ping", "custom"]) {
      const request = { method, id: 1 };
      for (const invalid of [
        { jsonrpc: "1.0" }, { jsonrpc: undefined }, { method: false }, { method: null },
        { result: {} }, { error: {} }, { extra: undefined },
        ...[undefined, null, false, {}, [], 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(id => ({ id })),
        ...[undefined, null, true, 42, "x", [], new Date(), new Map()].map(params => ({ params })),
      ]) emit({ ...request, ...invalid }, targetOrigin);
      emit({ method, params: {} }, targetOrigin);
    }
    await Promise.resolve();
    expect(handler).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
    client.close();
  });

  it("allows replacing a handler and restoring the default without stale unsubscribes", async () => {
    const { client, emit, posts } = embedded({ targetOrigin });
    const handler: HostRequestHandler = async params => ({ echo: params });
    const first = client.onHostRequest("ping", handler);
    const second = client.onHostRequest("ping", handler);
    first();
    emit({ method: "ping", id: "one", params: { n: 1 } }, targetOrigin);
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    second();
    emit({ method: "ping", id: "two" }, targetOrigin);
    expect(posts).toStrictEqual([
      [{ jsonrpc: "2.0", id: "one", result: { echo: { n: 1 } } }, targetOrigin],
      [{ jsonrpc: "2.0", id: "two", result: {} }, targetOrigin],
    ]);
    client.close();
    expect(() => client.onHostRequest("late", handler)).toThrow("Client closed");
  });

  it.each([
    [new RpcError(-32001, "Declined", false), { code: -32001, message: "Declined", data: false }],
    [new RpcError(-32002, "Unavailable"), { code: -32002, message: "Unavailable" }],
    [new Error("private details"), { code: -32603, message: "Internal error" }],
  ] as const)("serializes only public handler errors for %s", async (failure, error) => {
    const { client, emit, posts } = embedded({ targetOrigin });
    client.onHostRequest("sync", () => { throw failure; });
    client.onHostRequest("async", async () => { throw failure; });
    emit({ id: 1, method: "sync" }, targetOrigin);
    emit({ id: 2, method: "async" }, targetOrigin);
    await vi.waitFor(() => expect(posts).toHaveLength(2));
    expect(posts).toStrictEqual([1, 2].map(id => [{ jsonrpc: "2.0", id, error }, targetOrigin]));
    client.close();
  });

  it("keeps host requests separate from an outgoing tool call with the same id", async () => {
    const { client, sent, emit, reply } = session();
    const pending = client.callTool("demo");
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    const id = sent[2]!.id;
    emit({ jsonrpc: "2.0", id, method: "ping", result: { mixed: true } });
    emit({ jsonrpc: "2.0", id, method: "ping" });
    reply(id, { result: { tool: true } });
    await expect(pending).resolves.toEqual({ tool: true });
    expect(sent.slice(3)).toStrictEqual([{ jsonrpc: "2.0", id, result: {} }]);
    client.close();
  });

  it("drops both results and errors when closed during an async handler", async () => {
    const { client, emit, posts } = embedded({ targetOrigin });
    const handler = vi.fn(async ({ fail }: Metadata) => {
      await Promise.resolve();
      if (fail) throw new RpcError(-32000, "Too late");
      return {};
    });
    client.onHostRequest("wait", handler);
    emit({ id: 1, method: "wait" }, targetOrigin);
    emit({ id: 2, method: "wait", params: { fail: true } }, targetOrigin);
    expect(handler).toHaveBeenCalledTimes(2);
    client.close();
    await Promise.allSettled(handler.mock.results.map(({ value }) => value));
    expect(posts).toEqual([]);
  });
});

describe("MCP Apps channel", () => {
  it.each([
    [{}, targetOrigin], [{ targetOrigin: "*" }, targetOrigin],
    [{}, "null"], [{ targetOrigin: "*" }, "null"],
  ] as const)("pins only the host's initialization reply for %j from %s", async (options, origin) => {
    const { client, emit, posts } = embedded(options);
    const initialized = client.initialize();
    expect(posts[0]).toEqual([expect.objectContaining({ method: "ui/initialize" }), "*"]);
    const id = posts[0]![0].id;
    const other = origin === "null" ? targetOrigin : "null";
    const early = { id, result: { ...handshake, hostContext: { early: true } } };
    emit(early, other, {});
    emit({ ...early, id: id + 1 }, other);
    emit({ ...early, jsonrpc: "1.0" }, other);
    emit({ ...early, error: {} }, other);
    emit({ method: "ui/notifications/host-context-changed", params: {} }, other);
    for (const invalid of ["*", "", "invalid", targetOrigin + "/path", "about:blank"]) emit(early, invalid);
    emit({ id, result: handshake }, origin);
    await initialized;
    expect(client.getHostContext()).toEqual(handshake.hostContext);
    const target = origin === "null" ? "*" : origin;
    expect(posts[1]).toEqual([{ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} }, target]);

    const input = vi.fn();
    client.onToolInput(input);
    const notification = { method: "ui/notifications/tool-input", params: { name: "test" } };
    emit(notification, other);
    emit(notification, "https://wrong.example");
    emit(notification, origin, {});
    emit(notification, origin);
    expect(input).toHaveBeenCalledExactlyOnceWith(notification.params);
    const pending = client.callTool("demo");
    await vi.waitFor(() => expect(posts).toHaveLength(3));
    expect(posts[2]![1]).toBe(target);
    const reply = { id: posts[2]![0].id, result: { ignored: true } };
    emit(reply, other);
    emit(reply, origin, {});
    emit({ ...reply, result: { ok: true } }, origin);
    await expect(pending).resolves.toEqual({ ok: true });
    client.close();
  });

  it("validates explicit origins and pins both sides before initialization", async () => {
    for (const invalid of ["null", "", "invalid", "file:///tmp", targetOrigin + "/", targetOrigin + "/path"]) {
      expect(() => embedded({ targetOrigin: invalid })).toThrow(TypeError);
    }
    const { client, emit, posts } = embedded({ targetOrigin });
    const initialized = client.initialize();
    expect(posts[0]![1]).toBe(targetOrigin);
    const id = posts[0]![0].id;
    const wrong = { id, result: { ...handshake, hostCapabilities: {} } };
    emit(wrong, "null");
    emit(wrong, "https://wrong.example");
    emit(wrong, targetOrigin, {});
    emit({ id, result: handshake }, targetOrigin);
    await expect(initialized).resolves.toEqual(handshake.hostCapabilities);
    expect(posts[1]![1]).toBe(targetOrigin);
    client.close();
  });

  it("isolates negotiated capabilities and merged context across reads and subscriptions", async () => {
    const { client, emit } = session(structuredClone(handshake));
    expect(client.getHostCapabilities()).toBeUndefined();
    expect(client.getHostContext()).toBeUndefined();
    const initialized = client.initialize();
    expect(client.getHostCapabilities()).toBeUndefined();
    expect(client.getHostContext()).toBeUndefined();
    const capabilities = await initialized;
    const snapshot = client.getHostCapabilities()!;
    expect(snapshot).toEqual({ message: { text: {} } });
    Object.assign(snapshot.message as object, { text: false });
    Object.assign(capabilities.message as object, { text: false });
    expect(client.getHostCapabilities()).toEqual({ message: { text: {} } });
    const initial = client.getHostContext()!;
    expect(initial).toEqual({ theme: "dark", locale: "es" });
    Object.assign(initial, { theme: "changed" });
    client.onHostContext(context => Object.assign(context, { theme: "changed" }));
    emit({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { styles: { color: "blue" } } });
    const updated = client.getHostContext()!;
    Object.assign(updated.styles as object, { color: "red" });
    client.onHostContext(context => Object.assign(context.styles as object, { color: "orange" }));
    expect(client.getHostContext()).toEqual({ theme: "dark", locale: "es", styles: { color: "blue" } });
    client.close();
  });

  it("exposes negotiated capabilities and context inside initial handshake callbacks", async () => {
    const { client, host, emit } = session(structuredClone(handshake));
    const seen: Array<{ event: string; caps: Metadata | undefined; ctx: Metadata | undefined }> = [];
    const origPost = host.postMessage.bind(host);
    host.postMessage = (message: unknown, origin: string) => {
      origPost(message, origin);
      if ((message as { method?: string })?.method === "ui/notifications/initialized") {
        emit({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: {} } });
      }
    };
    client.onHostContext(() => {
      seen.push({ event: "context", caps: client.getHostCapabilities(), ctx: client.getHostContext() });
    });
    client.onToolResult(() => {
      seen.push({ event: "tool-result", caps: client.getHostCapabilities(), ctx: client.getHostContext() });
    });
    await client.initialize();
    expect(seen).toEqual([
      { event: "tool-result", caps: handshake.hostCapabilities, ctx: handshake.hostContext },
      { event: "context", caps: handshake.hostCapabilities, ctx: handshake.hostContext },
    ]);
    client.close();
  });

  it("keeps host state unavailable if the initialized notification fails", async () => {
    const { client, host } = session();
    const initialized = client.initialize();
    vi.spyOn(host, "postMessage").mockImplementationOnce(() => { throw new Error("closed view"); });
    await expect(initialized).rejects.toThrow("closed view");
    expect(client.getHostCapabilities()).toBeUndefined();
    expect(client.getHostContext()).toBeUndefined();
    const listener = vi.fn();
    client.onHostContext(listener);
    expect(listener).not.toHaveBeenCalled();
    client.close();
  });

  it("sends only defined size axes and rejects invalid sizes before initialization", async () => {
    const { client, sent } = session();
    for (const invalid of [{}, -1, Infinity, { width: NaN }, { height: -1 }, { width: 1, height: Infinity }]) {
      await expect(client.notifySizeChanged(invalid)).rejects.toThrow(RangeError);
    }
    expect(sent).toEqual([]);
    const extra: ViewSize = { width: 0 };
    Object.assign(extra, { height: undefined, extra: true });
    await client.notifySizeChanged(extra);
    await client.notifySizeChanged({ height: 0 });
    await client.notifySizeChanged({ width: 300.5, height: 120 });
    expect(sent.slice(2)).toStrictEqual([{ width: 0 }, { height: 0 }, { width: 300.5, height: 120 }].map(
      params => ({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params }),
    ));
    client.close();
  });

  it("carries versions outside tool arguments and restores structured conflicts", async () => {
    const { client, sent, reply } = session();
    await client.initialize();
    const error = new VersionConflictError("v1", "v2");
    const args = { expectedVersion: "application field" };
    for (const response of [
      { error: error.toRpcError() },
      { result: { isError: true, structuredContent: error.data } },
    ]) {
      const count = sent.length;
      const pending = client.callTool("reply", args, { expectedVersion: "v1" });
      await vi.waitFor(() => expect(sent.length).toBeGreaterThan(count));
      const frame = sent.at(-1)!;
      expect(frame.params).toEqual({ name: "reply", arguments: args, _meta: { expectedVersion: "v1" } });
      reply(frame.id, response);
      await expect(pending).rejects.toMatchObject({
        code: "version_conflict", status: 409, expectedVersion: "v1", currentVersion: "v2", refreshRequired: true,
      });
    }
    await expect(client.callTool("reply", {}, { expectedVersion: "" })).rejects.toThrow(TypeError);
    client.close();
  });

  it("initializes once, filters unrelated frames, and correlates reversed tool replies", async () => {
    const { client, sent, emit, reply, host } = session();
    const a = client.callTool("a", { id: 1 });
    const b = client.callTool("b");
    await vi.waitFor(() => expect(sent).toHaveLength(4));
    expect(sent[0]).toMatchObject({
      method: "ui/initialize", params: { appInfo, protocolVersion: "2026-01-26", appCapabilities: {} },
    });
    expect(sent[1]).toEqual({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    expect(sent[2]).toMatchObject({ method: "tools/call", params: { name: "a", arguments: { id: 1 } } });
    const bad = { jsonrpc: "2.0", id: sent[2]!.id, result: { bad: true } };
    emit(bad, "https://wrong.example", host);
    emit(bad, targetOrigin, {});
    emit({ ...bad, jsonrpc: "1.0" });
    emit({ ...bad, error: {} });
    reply(sent[3]!.id, { result: { b: true } });
    reply(sent[2]!.id, { result: { a: true } });
    await expect(Promise.all([a, b])).resolves.toEqual([{ a: true }, { b: true }]);
    client.close();
  });

  it("completes the embedded handshake even when the page has a window.openai shim", async () => {
    const callTool = vi.fn();
    vi.stubGlobal("window", { openai: { callTool }, parent: {} });
    try {
      const { client, sent } = session();
      await client.initialize();
      expect(sent.map(frame => frame.method)).toEqual(["ui/initialize", "ui/notifications/initialized"]);
      expect(callTool).not.toHaveBeenCalled();
      client.close();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("merges partial host context, replays the latest snapshot and unsubscribes", async () => {
    const { client, emit } = session();
    const handler = vi.fn();
    const unsubscribe = client.onHostContext(handler);
    await client.initialize();
    expect(handler).toHaveBeenCalledWith(handshake.hostContext);
    emit({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" } });
    unsubscribe();
    expect(handler).toHaveBeenLastCalledWith({ theme: "light", locale: "es" });
    const late = vi.fn();
    client.onHostContext(late);
    expect(late).toHaveBeenCalledWith({ theme: "light", locale: "es" });
    for (const [event, listen] of [
      ["tool-input", client.onToolInput], ["tool-result", client.onToolResult], ["tool-cancelled", client.onToolCancelled],
    ] as const) {
      const cb = vi.fn();
      const stop = listen(cb);
      const frame = { jsonrpc: "2.0", method: "ui/notifications/" + event, params: { event } };
      emit({ ...frame, id: 2 });
      emit(frame);
      stop();
      emit(frame);
      expect(cb).toHaveBeenCalledExactlyOnceWith({ event });
    }
    client.close();
  });

  it("deduplicates concurrent and acknowledged delivery and reports host failures", async () => {
    const { client, sent, reply } = session();
    const send = (idempotencyKey: string) => client.sendMessage("hi", { idempotencyKey });
    const first = send("x");
    expect(await send("x")).toEqual({ status: "duplicate" });
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toMatchObject({
      method: "ui/message", params: { role: "user", content: [{ type: "text", text: "hi" }] },
    });
    reply(sent[2]!.id, { result: {} });
    expect(await first).toEqual({ status: "sent" });
    expect(await send("x")).toEqual({ status: "duplicate" });
    for (const [key, frame, status] of [
      ["a", { result: { isError: true } }, "failed"],
      ["a", { result: {} }, "sent"],
      ["b", { error: { code: -32601, message: "Unavailable" } }, "unsupported"],
      ["c", { error: { code: -32000, message: "Rejected" } }, "failed"],
    ] as const) {
      const length = sent.length;
      const pending = send(key);
      await vi.waitFor(() => expect(sent.length).toBe(length + 1));
      reply(sent.at(-1)!.id, frame);
      expect(await pending).toMatchObject({ status });
    }
    client.close();
  });

  it("respects missing message support and rejects incompatible handshakes", async () => {
    const { client, sent } = session({ ...handshake, hostCapabilities: {} });
    expect(await client.sendMessage("hi", { idempotencyKey: "k" })).toEqual({ status: "unsupported" });
    expect(await client.sendMessage("hi", { idempotencyKey: "k" })).toEqual({ status: "unsupported" });
    expect(sent).toHaveLength(2);
    client.close();
    const stale = session({ ...handshake, protocolVersion: "unknown" });
    await expect(stale.client.callTool("demo")).rejects.toThrow("initialization");
    expect(stale.sent).toHaveLength(1);
    stale.client.close();
  });

  it("allows the same key after a synchronous dispatch failure", async () => {
    const { client, host, sent, reply } = session();
    await client.initialize();
    const post = vi.spyOn(host, "postMessage").mockImplementationOnce(() => { throw new Error("clone failed"); });
    const send = () => client.sendMessage("retry", { idempotencyKey: "key" });
    expect(await send()).toMatchObject({ status: "failed" });
    const retry = send();
    await vi.waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    reply(sent.at(-1)!.id, { result: {} });
    expect(await retry).toEqual({ status: "sent" });
    client.close();
  });

  it("sends overwrite-only context, safe links, display requests and one-way sizes", async () => {
    const { client, sent, reply } = session();
    for (const url of ["javascript:alert(1)", "file:///tmp/a", "data:,test", "/relative"]) {
      await expect(client.openLink(url)).rejects.toThrow();
    }
    expect(sent).toEqual([]);
    const content = [{ type: "text", text: "one" }];
    const calls = [
      client.updateModelContext(content), client.updateModelContext("two"),
      client.openLink("https://example.com/a"), client.openLink("http://localhost/"),
      client.requestDisplayMode("fullscreen"),
    ];
    await vi.waitFor(() => expect(sent).toHaveLength(7));
    expect(sent.slice(2).map(({ method, params }) => [method, params])).toEqual([
      ["ui/update-model-context", { content }],
      ["ui/update-model-context", { content: [{ type: "text", text: "two" }] }],
      ["ui/open-link", { url: "https://example.com/a" }], ["ui/open-link", { url: "http://localhost/" }],
      ["ui/request-display-mode", { mode: "fullscreen" }],
    ]);
    for (const frame of sent.slice(2)) reply(frame.id, { result: {} });
    await Promise.all(calls);
    await client.notifySizeChanged(42);
    expect(sent.at(-1)).toEqual({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 42 } });
    client.close();
  });

  it("times out unanswered calls and closes pending requests and listeners", async () => {
    vi.useFakeTimers();
    const { client, listening } = session();
    const timeout = expect(client.callTool("wait")).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(510);
    await timeout;
    const key = { idempotencyKey: "uncertain" };
    const delivery = client.sendMessage("timeout", key);
    await vi.advanceTimersByTimeAsync(510);
    expect(await delivery).toMatchObject({ status: "failed" });
    expect(await client.sendMessage("timeout", key)).toEqual({ status: "duplicate" });
    const pending = expect(client.callTool("pending")).rejects.toThrow("closed");
    await vi.advanceTimersByTimeAsync(0);
    client.close();
    await pending;
    expect(listening()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await expect(client.callTool("late")).rejects.toThrow("closed");
  });
});

describe("headless lifecycle", () => {
  it("compares both axes within epsilon and notices axes being added or removed", () => {
    vi.useFakeTimers();
    let size: ViewSize = {};
    const reported: ViewSize[] = [];
    let signal!: () => void;
    const stop = observeAutoResize(() => size, value => reported.push(value), {
      subscribe(cb) { signal = cb; return () => {}; }, delayMs: 10,
    });
    for (size of [
      {}, { width: NaN }, { width: 10, height: -1 }, { width: 10 }, { width: 11 },
      { width: 10, height: 0 }, { width: 11, height: 1 }, { width: 12, height: 0 },
      { width: 12, height: 2 }, { height: 2 },
    ]) {
      signal();
      vi.advanceTimersByTime(10);
    }
    expect(reported).toEqual([
      { width: 10 }, { width: 10, height: 0 }, { width: 12, height: 0 }, { width: 12, height: 2 }, { height: 2 },
    ]);
    stop();
  });

  it.each(["width", "height", "both"])("bounds A-B-A feedback on a reused size (%s)", axis => {
    vi.useFakeTimers();
    const a = { width: 200, height: 100 };
    const b = { width: axis === "height" ? 200 : 300, height: axis === "width" ? 100 : 150 };
    const size = { ...a };
    let signal!: () => void;
    const reported: ViewSize[] = [];
    const stop = observeAutoResize(() => size, (value: ViewSize) => {
      reported.push({ ...value });
      Object.assign(size, reported.length % 2 ? b : a);
      signal();
    }, { subscribe(cb) { signal = cb; return () => {}; } });
    vi.advanceTimersByTime(100);
    expect(reported).toEqual([a, b]);
    vi.advanceTimersByTime(1_000);
    expect(reported).toEqual([a, b, a]);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("only applies custom properties with string values", () => {
    const style = { setProperty: vi.fn() };
    applyHostCssVariables(style, { color: "red", "--accent": "blue", "--": "x", "--a;b": "x", "--count": 1 });
    expect(style.setProperty).toHaveBeenCalledExactlyOnceWith("--accent", "blue");
  });

  it("syncs the root color scheme for light-dark variables across host theme changes", async () => {
    const variables = { "--ink": "light-dark(black, white)", "color-scheme": "normal" };
    const { client, emit } = session({ ...handshake, hostContext: { theme: "dark", styles: { variables } } });
    const root = new Map<string, string>();
    const style = { setProperty: (name: string, value: string) => root.set(name, value) };
    client.onHostContext(({ theme, styles }) => {
      applyHostCssVariables(style, (styles as { variables: Metadata }).variables, theme);
    });
    await client.initialize();
    expect(Object.fromEntries(root)).toEqual({ "--ink": variables["--ink"], "color-scheme": "dark" });
    emit({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: { theme: "light" } });
    expect(root.get("color-scheme")).toBe("light");
    for (const theme of [undefined, null, "system", "dark light", {}]) {
      applyHostCssVariables(style, variables, theme);
      expect(root.get("color-scheme")).toBe("light");
    }
    client.close();
  });

  it("coalesces bursts and stops feedback loops without blocking later changes", () => {
    vi.useFakeTimers();
    let height = 100;
    const measure = vi.fn(() => height);
    const notify = vi.fn();
    let signal!: () => void;
    const detach = vi.fn();
    const stop = observeAutoResize(measure, notify, {
      subscribe(cb) { signal = cb; return detach; }, delayMs: 10,
    });
    for (height of [NaN, -1, 100, 100.5, 120, 100]) {
      signal();
      signal();
      vi.advanceTimersByTime(10);
    }
    expect(measure).toHaveBeenCalledTimes(6);
    expect(notify.mock.calls).toEqual([[100], [120]]);
    vi.advanceTimersByTime(300);
    expect(notify.mock.calls).toEqual([[100], [120], [100]]);
    signal();
    stop();
    signal();
    vi.runAllTimers();
    expect(detach).toHaveBeenCalledOnce();
    expect(measure).toHaveBeenCalledTimes(7);
  });

  it("bounds settling when every notification reverses the layout", () => {
    vi.useFakeTimers();
    let height = 150;
    let signal!: () => void;
    const notify = vi.fn(() => {
      height = height === 150 ? 80 : 150;
      signal();
    });
    const stop = observeAutoResize(() => height, notify, {
      subscribe(cb) { signal = cb; return () => {}; },
    });
    vi.advanceTimersByTime(2_000);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it("refreshes on foreground visibility and window focus, then removes both listeners", () => {
    const target = Object.assign(new EventTarget(), { hidden: true, defaultView: new EventTarget() });
    const cb = vi.fn();
    const stop = onSurfaceVisible(target, cb);
    target.dispatchEvent(new Event("visibilitychange"));
    target.hidden = false;
    target.dispatchEvent(new Event("visibilitychange"));
    target.defaultView.dispatchEvent(new Event("focus"));
    stop();
    target.defaultView.dispatchEvent(new Event("focus"));
    target.dispatchEvent(new Event("visibilitychange"));
    expect(cb).toHaveBeenCalledTimes(2);
  });
});
