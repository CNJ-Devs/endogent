import type { Metadata } from "../contracts/index.js";
import { conversation, embedded, profile } from "./shared.js";
import { surfaceEntrypoints, surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

const surfaces = ["thread", "global"] as const;
export type CodexEntrypoint = typeof surfaces[number] | "cli";

export function codexProfile(entrypoint: CodexEntrypoint, version?: string) {
  return profile("codex", entrypoint, version, entrypoint === "thread" || entrypoint === "global" ? {
    ...(entrypoint === "thread" ? conversation : embedded), webMcp: true, openaiWidget: true,
  } : {});
}

export interface CodexSurfaceOptions extends SurfaceMetaOptions {
  entrypoints?: readonly (typeof surfaces[number])[];
  widgetAccessible?: boolean;
  allowBlob?: boolean;
}

export function defineCodexSurfaceMeta(options: CodexSurfaceOptions) {
  const { entrypoints = ["thread"], widgetAccessible = false, allowBlob = false } = options;
  const { ui } = surfaceMeta(options, allowBlob === true);
  const { connectDomains = [], resourceDomains = [], frameDomains } = ui.csp ?? {};
  return {
    ui,
    "openai/ui": { entrypoints: surfaceEntrypoints(entrypoints, surfaces) },
    "openai/outputTemplate": ui.resourceUri,
    "openai/widgetAccessible": widgetAccessible,
    "openai/widgetCSP": {
      connect_domains: connectDomains,
      resource_domains: resourceDomains,
      ...(frameDomains !== undefined && { frame_domains: frameDomains }),
    },
  };
}

export interface WebMcpTool<T> {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Metadata };
  annotations: { readOnlyHint: true };
  execute(): Promise<T>;
}

export interface WebMcpDocument<T> {
  modelContext?: {
    registerTool(tool: WebMcpTool<T>, options: { signal: { readonly aborted: boolean } }): void | Promise<void>;
    unregisterTool?(name: string): void;
  };
}

// Native DOM types may lack the optional APIs. Headless consumers have no DOM library at all.
type BrowserObject<K extends "Document" | "Window"> =
  typeof globalThis extends Record<K, { prototype: infer T }> ? T : never;

export interface WebMcpBridgeOptions<T> {
  document?: WebMcpDocument<T> | BrowserObject<"Document">;
  name?: string;
  description?: string;
  readState(): T | Promise<T>;
  updateModelContext(state: T): unknown;
}

/** Expose only model-safe state. Both the pull tool and explicit pushes read it at invocation time. */
export function createWebMcpBridge<T>(options: WebMcpBridgeOptions<T>) {
  const { name = "read_state", description = "Read the current application state" } = options;
  const document = options.document ?? (globalThis as { document?: WebMcpDocument<T> }).document;
  const context = (document as WebMcpDocument<T> | undefined)?.modelContext;
  let supported = typeof context?.registerTool === "function";
  let registered = false;
  let disposed = false;
  let latest = 0;
  let delivery = Promise.resolve();
  const controller = supported ? new AbortController() : undefined;

  async function read() {
    if (disposed || !supported) throw new Error("WebMCP bridge unavailable");
    return options.readState();
  }

  async function register() {
    if (!context || !controller) return false;
    try {
      const pending = context.registerTool({
        name, description, inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true }, execute: read,
      }, { signal: controller.signal });
      if (pending) await pending;
    } catch {
      supported = false;
      return false;
    }
    // Only unregister by name after successful registration on older hosts.
    if (disposed) context.unregisterTool?.(name);
    else registered = true;
    return registered;
  }

  const ready = register();
  return {
    get supported() { return supported && !disposed; },
    ready,
    async updateModelContext() {
      if (!await ready || disposed) return;
      const request = ++latest;
      const state = await read();
      // Context replaces the previous value. Discard stale reads and order writes already in flight.
      const push = delivery.then(async () => {
        if (!disposed && request === latest) await options.updateModelContext(state);
      });
      delivery = push.catch(() => {});
      return push;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      controller?.abort();
      if (registered) context?.unregisterTool?.(name);
    },
  };
}

export interface OpenAiWindow {
  openai?: {
    callTool?(name: string, args: Metadata): unknown;
    sendFollowUpMessage?(message: { prompt: string }): unknown;
    openExternal?(link: { href: string }): unknown;
  };
}

export function createOpenAiWindowBridge(
  target: OpenAiWindow | BrowserObject<"Window"> = (globalThis as { window?: OpenAiWindow }).window ?? {},
) {
  const api = (target as OpenAiWindow).openai;
  return {
    supported: !!(api?.callTool || api?.sendFollowUpMessage || api?.openExternal),
    callTool: (name: string, args: Metadata = {}) => api?.callTool?.(name, args),
    sendMessage: (prompt: string) => api?.sendFollowUpMessage?.({ prompt }),
    openLink(url: string) {
      const { protocol, href } = new URL(url);
      if (protocol !== "https:" && protocol !== "http:") throw new TypeError("Expected HTTP(S) link");
      return api?.openExternal?.({ href });
    },
  };
}
