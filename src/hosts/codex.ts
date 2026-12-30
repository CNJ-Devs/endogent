import type { Metadata } from "../contracts/index.js";
import { conversation, embedded, profile, record } from "./shared.js";
import { isDomainName, surfaceEntrypoints, surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

export type CodexSurfaceEntrypoint =
  | { type: "thread" }
  | { type: "global"; greeting?: string }
  | { type: "deepLink"; patterns: readonly string[] }
  | { type: "file"; extensions: readonly string[] };
export type CodexEntrypoint = CodexSurfaceEntrypoint["type"] | "cli";

export function codexProfile(entrypoint: CodexEntrypoint, version?: string) {
  const surface = ["thread", "global", "deepLink", "file"].includes(entrypoint);
  return profile("codex", entrypoint, version, surface ? {
    ...(entrypoint === "thread" ? conversation : embedded), webMcp: true, openaiWidget: true,
  } : {});
}

/** Set legacyWidgetMeta to false for SEP-1865 hosts that do not need ChatGPT widget fields. */
export type CodexSurfaceOptions<Legacy extends boolean = true> = SurfaceMetaOptions & {
  entrypoints?: readonly ("thread" | "global" | CodexSurfaceEntrypoint)[];
  widgetAccessible?: boolean;
  allowBlob?: boolean;
} & (Legacy extends true ? { legacyWidgetMeta?: true } : { legacyWidgetMeta: false });

function isDeepLinkPattern(value: string) {
  // Only the authority has host-specific restrictions. Preserve URLPattern syntax in the path and query.
  const origin = /^https?:\/\/[^/?#]+/i.exec(value)?.[0];
  if (!origin || /[\\@%]|:$/.test(origin) || /[\s\u0000-\u001f\u007f]/.test(value)) {
    return false;
  }
  const address = origin.replace(/:\*$/, "");
  if (!URL.canParse(address)) return false;
  const host = new URL(address).hostname.replace(/^\*\./, "");
  return host.length <= 253 && host.includes(".") && !/^\d+\.\d+\.\d+\.\d+$/.test(host) && isDomainName(host);
}

function isFileExtension(value: string) {
  return value.startsWith(".") && !/[,*/\\\s\u0000-\u001f\u007f]/.test(value) &&
    value.slice(1).split(".").every(Boolean);
}

function entrypointList(value: unknown, valid: (item: string) => boolean): string[] {
  if (!Array.isArray(value) || !value.length) throw new TypeError("Expected a non-empty entrypoint list");
  const items = [...value];
  if (items.some(item => typeof item !== "string" || !valid(item))) throw new TypeError("Invalid entrypoint list item");
  return items;
}

function codexEntrypoint({ type, greeting, patterns, extensions }: Metadata): CodexSurfaceEntrypoint {
  switch (type) {
    case "thread":
      return { type };
    case "global":
      if (greeting !== undefined && typeof greeting !== "string") throw new TypeError("Expected a string greeting");
      return { type, ...(greeting !== undefined && { greeting }) };
    case "deepLink":
      return { type, patterns: entrypointList(patterns, isDeepLinkPattern) };
    case "file":
      return { type, extensions: entrypointList(extensions, isFileExtension) };
    default:
      throw new RangeError("Unsupported Codex entrypoint");
  }
}

function widgetMeta(ui: ReturnType<typeof surfaceMeta>["ui"], widgetAccessible = false) {
  const { connectDomains = [], resourceDomains = [], frameDomains } = ui.csp ?? {};
  return {
    "openai/outputTemplate": ui.resourceUri,
    "openai/widgetAccessible": widgetAccessible,
    "openai/widgetCSP": {
      connect_domains: connectDomains,
      resource_domains: resourceDomains,
      ...(frameDomains !== undefined && { frame_domains: frameDomains }),
    },
  };
}

type CodexUiMeta = ReturnType<typeof surfaceMeta> & { "openai/ui": { entrypoints: CodexSurfaceEntrypoint[] } };
type WidgetMeta = ReturnType<typeof widgetMeta>;

export function defineCodexSurfaceMeta(options: CodexSurfaceOptions): CodexUiMeta & WidgetMeta;
export function defineCodexSurfaceMeta(options: CodexSurfaceOptions<false>): CodexUiMeta;
export function defineCodexSurfaceMeta(options: CodexSurfaceOptions<boolean>): CodexUiMeta & Partial<WidgetMeta>;
export function defineCodexSurfaceMeta(options: CodexSurfaceOptions<boolean>) {
  const { entrypoints = ["thread"], legacyWidgetMeta = true, allowBlob } = options;
  if (typeof legacyWidgetMeta !== "boolean") throw new TypeError("Expected a boolean legacyWidgetMeta");
  const { ui } = surfaceMeta(options, allowBlob === true);
  return {
    ui,
    "openai/ui": { entrypoints: surfaceEntrypoints(entrypoints, codexEntrypoint) },
    ...(legacyWidgetMeta && widgetMeta(ui, options.widgetAccessible)),
  };
}

const navigateMethod = "openai/notifications/navigate";

export interface OpenAiNavigateNotification {
  jsonrpc: "2.0";
  method: typeof navigateMethod;
  params: { url: string };
}

// Global entrypoint navigation carries an app-relative URL. Website links use a separate notification.
function isAppRelativeUrl(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.startsWith("//") &&
    !/[#\\\s\u0000-\u001f\u007f]/.test(value);
}

export function buildOpenAiNavigateNotification(url: string): OpenAiNavigateNotification {
  if (!isAppRelativeUrl(url)) throw new TypeError("Expected an app-relative URL without a fragment");
  return { jsonrpc: "2.0", method: navigateMethod, params: { url } };
}

export function isOpenAiNavigateNotification(value: unknown): value is OpenAiNavigateNotification {
  return record(value) && value.jsonrpc === "2.0" && value.method === navigateMethod &&
    Reflect.ownKeys(value).every(key => key === "jsonrpc" || key === "method" || key === "params") &&
    record(value.params) && isAppRelativeUrl(value.params.url);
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
