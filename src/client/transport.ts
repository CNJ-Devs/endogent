import type { Implementation, Metadata } from "../contracts/index.js";
import { isLoopbackHost, TOOL_PATH, WORKSPACE_HEADER } from "../contracts/loopback.js";
import { isVersion, VersionConflictError } from "../contracts/version.js";

type MessageListener = (event: { origin: string; source: unknown; data: unknown }) => void;

export interface PostMessageOptions {
  transport: "postMessage";
  appInfo: Implementation;
  appCapabilities?: Metadata;
  view: {
    addEventListener(type: "message", listener: MessageListener): void;
    removeEventListener(type: "message", listener: MessageListener): void;
  };
  host: { postMessage(message: unknown, targetOrigin: string): void };
  /** Omit or use "*" to learn the host window's origin from its initialization reply. */
  targetOrigin?: string;
  timeoutMs?: number;
}

export interface LoopbackClientOptions {
  transport: "loopback";
  baseUrl: string;
  workspaceId: string;
  fetch?: (url: string, init: {
    method: "POST";
    headers: Record<string, string>;
    body: string;
    redirect: "error";
    mode: "same-origin";
  }) => Promise<{ status: number; json(): Promise<unknown> }>;
}

export class LoopbackError extends Error {
  constructor(readonly status: number) {
    super(`Loopback request failed (HTTP ${status})`);
  }
}

export function loopbackTransport({ baseUrl, workspaceId, fetch: request = globalThis.fetch }: LoopbackClientOptions) {
  const authority = /^https?:\/\/([^/]+)\/?$/i.exec(baseUrl)?.[1];
  if (!authority || !isLoopbackHost(authority)) throw new TypeError("Expected a loopback origin");
  if (!workspaceId.trim()) throw new TypeError("Missing workspace ID");
  const { origin } = new URL(baseUrl);
  return async (params: Metadata, expectedVersion?: string) => {
    const response = await request(origin + TOOL_PATH, {
      method: "POST", redirect: "error", mode: "same-origin",
      // Browsers supply the actual Origin. Other fetch implementations may omit it.
      headers: {
        "Content-Type": "application/json", [WORKSPACE_HEADER]: workspaceId, Origin: origin,
        ...(expectedVersion !== undefined && { "If-Match": `"${expectedVersion}"` }),
      },
      body: JSON.stringify(params),
    });
    if (response.status === 409 && expectedVersion !== undefined) {
      let body: unknown;
      try { body = await response.json(); } catch { throw new LoopbackError(409); }
      checkVersionConflict(body, expectedVersion);
    }
    if (response.status < 200 || response.status >= 300) throw new LoopbackError(response.status);
    return response.json();
  };
}

export function record(value: unknown): value is Metadata {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function checkVersionConflict(data: unknown, expectedVersion: string) {
  if (record(data) && data.code === "version_conflict" && data.refreshRequired === true &&
      isVersion(data.currentVersion)) {
    throw new VersionConflictError(expectedVersion, data.currentVersion);
  }
}

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

export class DispatchError extends Error {}

let nextId = 0;

function isConcreteOrigin(origin: string) {
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}

export function postMessageTransport(
  { view, host, targetOrigin = "*", timeoutMs = 30_000 }: PostMessageOptions,
  receive: (method: string, params: Metadata) => void,
) {
  if (targetOrigin !== "*" && !isConcreteOrigin(targetOrigin)) throw new TypeError("Expected a host origin");
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError("Invalid request timeout");
  }
  let closed = false;
  const pending = new Map<number, { method: string; finish(response: Metadata | Error): void }>();
  const listen: MessageListener = ({ origin, source, data }) => {
    if (source !== host || (targetOrigin !== "*" && origin !== targetOrigin)) return;
    if (!record(data) || data.jsonrpc !== "2.0") return;
    if ("method" in data) {
      if (targetOrigin !== "*" && !("id" in data) && typeof data.method === "string" && record(data.params)) {
        receive(data.method, data.params);
      }
      return;
    }
    if (typeof data.id !== "number" || ("result" in data) === ("error" in data)) return;
    const request = pending.get(data.id);
    if (!request) return;
    if (targetOrigin === "*") {
      if (request.method !== "ui/initialize" || (origin !== "null" && !isConcreteOrigin(origin))) return;
      targetOrigin = origin;
    }
    request.finish(data);
  };
  view.addEventListener("message", listen);

  function post(message: Metadata) {
    if (closed) throw new Error("Client closed");
    // Opaque origins can be matched on receipt but cannot be used as postMessage targets.
    host.postMessage({ jsonrpc: "2.0", ...message }, targetOrigin === "null" ? "*" : targetOrigin);
  }

  return {
    request(method: string, params: Metadata): Promise<Metadata> {
      return new Promise((resolve, reject) => {
        const id = ++nextId;
        const timer = setTimeout(() => finish(new Error(`${method} timed out`)), timeoutMs);
        function finish(reply: Metadata | Error) {
          clearTimeout(timer);
          pending.delete(id);
          if (reply instanceof Error) return reject(reply);
          if (record(reply.result)) return resolve(reply.result);
          const error = reply.error;
          if (record(error) && typeof error.code === "number" && typeof error.message === "string") {
            return reject(new RpcError(error.code, error.message, error.data));
          }
          reject(new TypeError("Invalid JSON-RPC response"));
        }
        pending.set(id, { method, finish });
        try {
          post({ id, method, params });
        } catch (error) {
          finish(new DispatchError("Could not post message", { cause: error }));
        }
      });
    },
    notify(method: string, params: Metadata) {
      post({ method, params });
    },
    close() {
      closed = true;
      view.removeEventListener("message", listen);
      for (const { finish } of pending.values()) finish(new Error("Client closed"));
    },
  };
}
