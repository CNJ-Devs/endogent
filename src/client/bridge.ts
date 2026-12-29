import type { Metadata } from "../contracts/index.js";
import { isVersion, type CallToolOptions } from "../contracts/version.js";
import {
  checkVersionConflict, DispatchError, loopbackTransport, postMessageTransport, record, RpcError,
  type LoopbackClientOptions, type PostMessageOptions,
} from "./transport.js";

const UI_VERSION = "2026-01-26";
export type EndogentClientOptions = PostMessageOptions | LoopbackClientOptions;
export type DisplayMode = "inline" | "fullscreen" | "pip";
export type Content = string | readonly (Metadata & { type: string })[];
export type MessageDelivery =
  | { status: "sent" | "duplicate" | "unsupported" }
  | { status: "failed"; error: unknown };

type Listener = (params: Metadata) => void;

function blocks(content: Content) {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** Choose one channel per session. Calls never replay on a different transport. */
export function createEndogentClient(options: EndogentClientOptions) {
  const listeners = new Map<string, Set<Listener>>();
  const keys = new Set<string>();
  let context: Metadata | undefined;
  let initialized: Promise<Metadata> | undefined;
  let closed = false;

  function receive(method: string, params: Metadata) {
    if (!context || closed) return;
    if (method === "ui/notifications/host-context-changed") {
      context = { ...context, ...params };
      params = context;
    }
    listeners.get(method)?.forEach(listener => listener(params));
  }

  const rpc = options.transport === "postMessage" ? postMessageTransport(options, receive) : undefined;
  const http = options.transport === "loopback" ? loopbackTransport(options) : undefined;

  function subscribe(event: string, listener: Listener) {
    if (closed) throw new Error("Client closed");
    const method = "ui/notifications/" + event;
    const group = listeners.get(method) ?? new Set<Listener>();
    listeners.set(method, group);
    group.add(listener);
    if (event === "host-context-changed" && context) listener(context);
    return () => { group.delete(listener); };
  }

  async function connect(): Promise<Metadata> {
    if (!rpc || options.transport !== "postMessage") return {};
    const result = await rpc.request("ui/initialize", {
      protocolVersion: UI_VERSION, appInfo: options.appInfo, appCapabilities: options.appCapabilities ?? {},
    });
    if (result.protocolVersion !== UI_VERSION || !record(result.hostCapabilities) || !record(result.hostContext)) {
      throw new TypeError("Invalid MCP Apps initialization");
    }
    context = result.hostContext;
    rpc.notify("ui/notifications/initialized", {});
    receive("ui/notifications/host-context-changed", {});
    return result.hostCapabilities;
  }

  /** Subscribe before initialization to receive the initial tool notifications. Calls initialize lazily. */
  async function initialize() {
    if (closed) throw new Error("Client closed");
    return initialized ??= connect();
  }

  async function hostRequest(method: string, params: Metadata) {
    await initialize();
    if (!rpc) throw new RpcError(-32601, `${method} is unavailable over loopback`);
    return rpc.request(method, params);
  }

  return {
    initialize,
    async callTool(name: string, args: Metadata = {}, { expectedVersion }: CallToolOptions = {}) {
      const params = { name, arguments: args };
      if (closed) throw new Error("Client closed");
      if (expectedVersion === undefined) return http ? http(params) : hostRequest("tools/call", params);
      if (!isVersion(expectedVersion)) throw new TypeError("Invalid expectedVersion");
      if (http) return http(params, expectedVersion);
      try {
        const result = await hostRequest("tools/call", { ...params, _meta: { expectedVersion } });
        if (result.isError === true) checkVersionConflict(result.structuredContent, expectedVersion);
        return result;
      } catch (error) {
        if (error instanceof RpcError) checkVersionConflict(error.data, expectedVersion);
        throw error;
      }
    },
    /** Reserve the key before sending. A timeout leaves delivery uncertain, so keep the key until close. */
    async sendMessage(content: Content, { idempotencyKey }: { idempotencyKey: string }): Promise<MessageDelivery> {
      if (closed) return { status: "failed", error: new Error("Client closed") };
      if (!idempotencyKey.trim()) return { status: "failed", error: new TypeError("Missing idempotency key") };
      try {
        const capabilities = await initialize();
        if (!rpc || !record(capabilities.message)) return { status: "unsupported" };
        if (keys.has(idempotencyKey)) return { status: "duplicate" };
        keys.add(idempotencyKey);
        const result = await rpc.request("ui/message", { role: "user", content: blocks(content) });
        if (result.isError) {
          keys.delete(idempotencyKey);
          throw new Error("Host rejected message");
        }
        return { status: "sent" };
      } catch (error) {
        if (error instanceof RpcError || error instanceof DispatchError) keys.delete(idempotencyKey);
        if (error instanceof RpcError && error.code === -32601) return { status: "unsupported" };
        return { status: "failed", error };
      }
    },
    /**
     * Overwrite the previous context. The host defers delivery until a later turn.
     * This is one-way. The host never emits dismiss or consume callbacks.
     */
    updateModelContext(content: Content) {
      return hostRequest("ui/update-model-context", { content: blocks(content) });
    },
    async openLink(url: string) {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new TypeError("Expected HTTP(S) link");
      return hostRequest("ui/open-link", { url: parsed.href });
    },
    requestDisplayMode(mode: DisplayMode) {
      return hostRequest("ui/request-display-mode", { mode });
    },
    async notifySizeChanged(height: number) {
      if (!Number.isFinite(height) || height < 0) throw new RangeError("Invalid height");
      await initialize();
      rpc?.notify("ui/notifications/size-changed", { height });
    },
    onHostContext: (listener: Listener) => subscribe("host-context-changed", listener),
    onToolInput: (listener: Listener) => subscribe("tool-input", listener),
    onToolResult: (listener: Listener) => subscribe("tool-result", listener),
    onToolCancelled: (listener: Listener) => subscribe("tool-cancelled", listener),
    close() {
      closed = true;
      rpc?.close();
      listeners.clear();
      keys.clear();
    },
  };
}

export type EndogentClient = ReturnType<typeof createEndogentClient>;
