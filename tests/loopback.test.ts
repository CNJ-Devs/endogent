import { once } from "node:events";
import { createServer, request } from "node:http";
import { duplexPair } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createEndogentClient, type LoopbackClientOptions } from "../src/client/index.js";
import {
  createLoopbackBridgeHandler, createVersionedGuard, guardLoopbackRequest, VersionConflictError,
  type CallToolOptions, type LoopbackRequest,
} from "../src/server/index.js";

const workspaceId = "workspace-a";
const headers = {
  Host: "127.0.0.1:8123", Origin: "http://127.0.0.1:8123",
  "X-Endogent-Workspace-Id": workspaceId, "Content-Type": "application/json",
};
const guard = (extra: LoopbackRequest["headers"], method = "POST") =>
  guardLoopbackRequest({ method, headers: { ...headers, ...extra } }, { workspaceId });

describe("loopback guard", () => {
  it.each(["localhost", "LOCALHOST:3000", "127.0.0.1", "[::1]", "[::1]:65535"])("accepts %s", Host => {
    expect(guard({ Host, Origin: "http://" + Host })).toEqual({ ok: true });
  });

  it.each([
    undefined, "", "localhost.evil", "localhost.", "127.0.0.2", "0.0.0.0", "127.1", "2130706433", "::1",
    "localhost:65536", "localhost:0", "localhost:", "localhost/path", "localhost@evil", "localhost, localhost",
    " localhost", "localhost\n", "example.com",
  ])("denies invalid Host %j even for health", Host => {
    expect(guard({ Host }, "GET")).toMatchObject({ status: 403 });
  });

  it.each(["POST", "PUT", "PATCH", "DELETE", "post"])("requires same origin for %s", method => {
    for (const Origin of [undefined, "null", "http://localhost:8123", "http://127.0.0.1:8888",
      "https://127.0.0.1:8123", "http://127.0.0.1:8123/", "https://evil.example", [headers.Origin, headers.Origin]]) {
      expect(guard({ Origin }, method)).toMatchObject({ status: 403 });
    }
    expect(guard({ "Sec-Fetch-Site": "cross-site" }, method)).toMatchObject({ status: 403 });
    expect(guard({ "sec-fetch-site": "same-origin" }, method)).toEqual({ ok: true });
  });

  it("checks workspace identity on reads and writes and rejects ambiguous headers", () => {
    expect(guard({ Origin: undefined }, "GET")).toEqual({ ok: true });
    expect(guard({ "X-Endogent-Workspace-Id": undefined }, "GET")).toMatchObject({ status: 409 });
    expect(guard({ "X-Endogent-Workspace-Id": "workspace-b" })).toMatchObject({ status: 409 });
    expect(guard({ host: headers.Host })).toMatchObject({ status: 403 });
    expect(guardLoopbackRequest({
      headers, headersDistinct: { ...headers, Host: [headers.Host, headers.Host] },
    }, { workspaceId })).toMatchObject({ status: 403 });
    expect(guardLoopbackRequest({
      method: "POST", headers: { ...headers, Host: "[::1]:443", Origin: "https://[::1]" },
    }, { workspaceId, protocol: "https" })).toEqual({ ok: true });
  });
});

describe("loopback client", () => {
  it("sends one strong If-Match and keeps workspace and malformed 409s distinct from version conflicts", async () => {
    const fetch = vi.fn<NonNullable<LoopbackClientOptions["fetch"]>>()
      .mockResolvedValueOnce({ status: 409, json: async () => ({ error: "Workspace mismatch" }) })
      .mockResolvedValueOnce({ status: 409, json: async () => { throw new Error("bad response"); } });
    const client = createEndogentClient({ transport: "loopback", baseUrl: headers.Origin, workspaceId, fetch });
    for (const expectedVersion of ["*", 'W/"v1"', "a,b", "v1\n"]) {
      await expect(client.callTool("reply", {}, { expectedVersion })).rejects.toThrow(TypeError);
    }
    expect(fetch).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++) {
      await expect(client.callTool("reply", {}, { expectedVersion: "rev-1" }))
        .rejects.toThrow("Loopback request failed (HTTP 409)");
    }
    expect(fetch.mock.calls[0]![1]).toMatchObject({
      headers: { "If-Match": '"rev-1"' }, body: JSON.stringify({ name: "reply", arguments: {} }),
    });
  });

  it.each([403, 409])("surfaces HTTP %i without parsing an untrusted response", async status => {
    const json = vi.fn();
    const fetch = vi.fn(async () => ({ status, json }));
    const client = createEndogentClient({ transport: "loopback", baseUrl: headers.Origin, workspaceId, fetch });
    await expect(client.callTool("hello")).rejects.toMatchObject({ status });
    expect(json).not.toHaveBeenCalled();
    expect(await client.sendMessage("draft", { idempotencyKey: "1" })).toEqual({ status: "unsupported" });
    await expect(client.openLink("https://example.com")).rejects.toMatchObject({ code: -32601 });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("uses global fetch and refuses non-loopback origins or redirects", async () => {
    const fetch = vi.fn(async () => ({ status: 200, json: async () => ({ value: 1 }) }));
    vi.stubGlobal("fetch", fetch);
    try {
      const options = { transport: "loopback", workspaceId } as const;
      for (const baseUrl of ["https://remote.example", "http://127.1", "http://localhost@remote.example"]) {
        expect(() => createEndogentClient({ ...options, baseUrl })).toThrow();
      }
      const client = createEndogentClient({ ...options, baseUrl: headers.Origin + "/" });
      expect(await client.callTool("add", { x: 1 })).toEqual({ value: 1 });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(headers.Origin + "/tools/call", {
        method: "POST", redirect: "error", mode: "same-origin",
        body: JSON.stringify({ name: "add", arguments: { x: 1 } }),
        headers: { "Content-Type": "application/json", "X-Endogent-Workspace-Id": workspaceId, Origin: headers.Origin },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("bounds streamed UTF-8 bytes before dispatch, including split multibyte characters", async () => {
  const callTool = vi.fn(() => ({}));
  const data = new TextEncoder().encode(JSON.stringify({ name: "echo", arguments: { text: "雪" } }));
  async function run(bytes: Uint8Array, maxBodyBytes: number) {
    const handler = createLoopbackBridgeHandler({ workspaceId, callTool, maxBodyBytes });
    const res = { statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
    await handler({
      url: "/tools/call", method: "POST", headers,
      async *[Symbol.asyncIterator]() { for (const byte of bytes) yield Uint8Array.of(byte); },
    }, res);
    return res.statusCode;
  }
  expect(await run(data, data.length)).toBe(200);
  expect(await run(data, data.length - 1)).toBe(413);
  expect(await run(Uint8Array.of(255), 1)).toBe(400);
  expect(callTool).toHaveBeenCalledExactlyOnceWith("echo", { text: "雪" });
  expect(() => createLoopbackBridgeHandler({ workspaceId, callTool, maxBodyBytes: NaN })).toThrow();
});

it("serves guarded health and tool calls via node:http on 127.0.0.1", async () => {
  const versions = createVersionedGuard();
  const mutate = vi.fn(() => true);
  const callTool = vi.fn((name: string, args: unknown, context?: CallToolOptions) => {
    if (name === "fail") throw new Error("private diagnostics");
    if (name === "reply") return versions.run("decision", context!.expectedVersion!, mutate);
    if (name === "stale") throw new VersionConflictError("old", "new");
    return { name, args };
  });
  const server = createServer(createLoopbackBridgeHandler({ workspaceId, callTool, maxBodyBytes: 100 }));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    // Sandboxed runners can forbid TCP binds. Retain both HTTP parsers and every assertion.
    process.stderr.write("TCP bind denied (EPERM), exercising node:http over a duplex pair.\n");
  }
  try {
    const address = server.address();
    const port = address && typeof address === "object" ? address.port : 8123;
    const baseUrl = "http://127.0.0.1:" + port;
    function send(url: string, method: string, values: Record<string, string>, body?: string) {
      return new Promise<{ status: number; etag: string | undefined; json(): Promise<unknown> }>((resolve, reject) => {
        const req = request(url, {
          method, headers: { ...values, Connection: "close" },
          ...(!server.listening && {
            createConnection() {
              const [client, peer] = duplexPair();
              server.emit("connection", peer);
              return client;
            },
          }),
        }, res => {
          let text = "";
          res.setEncoding("utf8");
          res.on("error", reject);
          res.on("data", chunk => { text += chunk; });
          res.on("end", () => {
            if (!res.headers["content-type"]?.startsWith("application/json")) return reject(new Error("Expected JSON"));
            resolve({ status: res.statusCode!, etag: res.headers.etag, json: async () => JSON.parse(text) });
          });
        });
        req.on("error", reject);
        req.end(body);
      });
    }
    const fetch: LoopbackClientOptions["fetch"] = (url, init) => send(url, init.method, init.headers, init.body);
    const client = createEndogentClient({ transport: "loopback", baseUrl, workspaceId, fetch });
    const auth = { "X-Endogent-Workspace-Id": workspaceId };
    const health = await send(baseUrl + "/health", "GET", auth);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect((await send(baseUrl + "/health", "GET", {})).status).toBe(409);
    expect((await send(baseUrl + "/health", "GET", { ...auth, Host: "other.com" })).status).toBe(403);
    expect((await send(baseUrl + "/other", "GET", auth)).status).toBe(404);
    const post = (body: string, extra = {}) => send(baseUrl + "/tools/call", "POST", {
      ...auth, Origin: baseUrl, "Content-Type": "application/json; charset=utf-8", ...extra,
    }, body);
    const valid = JSON.stringify({ name: "echo", arguments: {} });
    expect((await post(valid, { Origin: "https://elsewhere.example" })).status).toBe(403);
    expect((await post(valid, { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post(valid, { "X-Endogent-Workspace-Id": "stale" })).status).toBe(409);
    expect((await post(valid, { "Content-Type": "text/plain" })).status).toBe(415);
    expect((await post("x".repeat(101))).status).toBe(413);
    for (const body of ["{", "null", "[]", "{}", '{"name":"echo","arguments":[]}']) {
      expect((await post(body)).status).toBe(400);
    }
    expect(callTool).not.toHaveBeenCalled();
    expect(await client.callTool("echo", { text: "hello" })).toEqual({ name: "echo", args: { text: "hello" } });
    const failed = await post(JSON.stringify({ name: "fail", arguments: {} }));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "Tool invocation failed" });
    expect(callTool).toHaveBeenCalledTimes(2);

    const reply = JSON.stringify({ name: "reply", arguments: {} });
    for (const match of ["", "*", 'W/"0"', '"0", "1"', '"0', ["0", "1"]]) {
      expect((await post(reply, { "If-Match": match })).status).toBe(400);
    }
    expect(callTool).toHaveBeenCalledTimes(2);
    const first = await post(reply, { "If-Match": '"0"' });
    expect(first.status).toBe(200);
    expect(first.etag).toBe('"1"');
    expect(await first.json()).toEqual({ result: true, version: "1" });
    expect(callTool).toHaveBeenLastCalledWith("reply", {}, { expectedVersion: "0" });
    const stale = await post(reply, { "If-Match": "0" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({
      error: "Version conflict", code: "version_conflict", currentVersion: "1", refreshRequired: true,
    });
    expect((await post(JSON.stringify({ name: "stale", arguments: {} }))).status).toBe(409);
    await expect(client.callTool("reply", {}, { expectedVersion: "0" })).rejects.toMatchObject({
      status: 409, code: "version_conflict", currentVersion: "1", expectedVersion: "0", refreshRequired: true,
    });
    expect(mutate).toHaveBeenCalledOnce();
    await expect(client.callTool("reply", {}, { expectedVersion: "1" })).resolves.toEqual({ result: true, version: "2" });
    expect(mutate).toHaveBeenCalledTimes(2);
  } finally {
    if (server.listening) server.close();
  }
});
