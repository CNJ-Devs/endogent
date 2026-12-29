import type { Metadata } from "../contracts/index.js";
import { isLoopbackHost, TOOL_PATH, WORKSPACE_HEADER } from "../contracts/loopback.js";
import { isVersion, VersionConflictError, type CallToolOptions } from "../contracts/version.js";
import { isRecord } from "./protocol.js";

type Headers = Readonly<Record<string, string | readonly string[] | undefined>>;

export interface LoopbackRequest {
  method?: string | undefined;
  url?: string | undefined;
  headers: Headers;
  /** Prefer uncombined values when the adapter otherwise drops duplicate headers. */
  headersDistinct?: Headers;
}

export interface LoopbackResponse {
  statusCode: number;
  setHeader(name: string, value: string): void;
  end(body: string): void;
}

export interface LoopbackOptions {
  workspaceId: string;
  protocol?: "http" | "https";
}

export type LoopbackDecision = { ok: true } | { ok: false; status: 403 | 409; error: string };

function header(req: LoopbackRequest, name: string): string | undefined {
  const entries = Object.entries(req.headersDistinct ?? req.headers)
    .filter(([key]) => key.toLowerCase() === name.toLowerCase());
  if (entries.length > 1) return "";
  const value = entries[0]?.[1];
  if (typeof value === "string" || value === undefined) return value;
  return value.length === 1 ? value[0] : "";
}

/** Bind the listener to loopback too. Workspace identity detects stale tabs, not user authority. */
export function guardLoopbackRequest(req: LoopbackRequest, options: LoopbackOptions): LoopbackDecision {
  const host = header(req, "host");
  const forbidden = { ok: false, status: 403, error: "Forbidden" } as const;
  if (!host || !isLoopbackHost(host)) return forbidden;
  if (["POST", "PUT", "PATCH", "DELETE"].includes(req.method?.toUpperCase() ?? "")) {
    const site = header(req, "sec-fetch-site")?.toLowerCase();
    if (site !== undefined && site !== "same-origin" && site !== "none") return forbidden;
    const protocol = options.protocol ?? "http";
    const origin = header(req, "origin")?.toLowerCase();
    if (origin !== new URL(`${protocol}://${host}`).origin) return forbidden;
  }
  if (!options.workspaceId.trim() || header(req, WORKSPACE_HEADER) !== options.workspaceId) {
    return { ok: false, status: 409, error: "Workspace mismatch" };
  }
  return { ok: true };
}

export interface LoopbackBridgeOptions extends LoopbackOptions {
  maxBodyBytes?: number;
  /** The application must authorize each tool and obtain any required consent here. */
  callTool(name: string, args: Metadata, context?: CallToolOptions): unknown;
}

/** Serve GET /health and POST /tools/call on a loopback-only listener. */
export function createLoopbackBridgeHandler(options: LoopbackBridgeOptions) {
  const limit = options.maxBodyBytes ?? 1024 * 1024;
  if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Invalid maxBodyBytes");
  return async (req: LoopbackRequest & AsyncIterable<Uint8Array>, res: LoopbackResponse): Promise<void> => {
    function send(status: number, body: unknown) {
      const json = JSON.stringify(body);
      if (json === undefined) throw new TypeError("Expected JSON result");
      if (status === 200 && isRecord(body)) {
        const version = Object.getOwnPropertyDescriptor(body, "version");
        if (version?.enumerable && isVersion(version.value)) res.setHeader("ETag", `"${version.value}"`);
      }
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(json);
    }
    const decision = guardLoopbackRequest(req, options);
    if (!decision.ok) return send(decision.status, { error: decision.error });
    if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
    if (req.method !== "POST" || req.url !== TOOL_PATH) return send(404, { error: "Not found" });
    const type = header(req, "content-type");
    if (!type || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(type)) {
      return send(415, { error: "Expected application/json" });
    }
    const match = header(req, "if-match");
    const expectedVersion = match?.startsWith('"') && match.endsWith('"') ? match.slice(1, -1) : match;
    if (expectedVersion !== undefined && !isVersion(expectedVersion)) {
      return send(400, { error: "Invalid If-Match" });
    }
    const oversized = () => send(413, { error: "Body too large" });
    if (Number(header(req, "content-length")) > limit) return oversized();
    let body: unknown;
    try {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let bytes = 0;
      let text = "";
      for await (const chunk of req) {
        bytes += chunk.byteLength;
        if (bytes > limit) return oversized();
        text += decoder.decode(chunk, { stream: true });
      }
      body = JSON.parse(text + decoder.decode());
    } catch {
      return send(400, { error: "Invalid JSON" });
    }
    if (!isRecord(body) || typeof body.name !== "string" || !body.name.trim() || !isRecord(body.arguments)) {
      return send(400, { error: "Invalid tool call" });
    }
    try {
      const result = expectedVersion === undefined
        ? await options.callTool(body.name, body.arguments)
        : await options.callTool(body.name, body.arguments, { expectedVersion });
      send(200, result);
    } catch (error) {
      if (error instanceof VersionConflictError) {
        return send(error.status, { error: "Version conflict", ...error.data });
      }
      send(500, { error: "Tool invocation failed" });
    }
  };
}
