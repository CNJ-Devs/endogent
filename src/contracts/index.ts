export const LEGACY_VERSION = "2025-11-25";
export const STATELESS_VERSION = "2026-07-28";
export const PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
export const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
export const CLIENT_INFO = "io.modelcontextprotocol/clientInfo";
export const SERVER_INFO = "io.modelcontextprotocol/serverInfo";
export const APP_EXTENSION = "io.modelcontextprotocol/ui";
export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
export const MAX_RESOURCE_BYTES = 10 * 1024 * 1024;
export const MAX_TOOL_RESULT_BYTES = 1024 * 1024;
export const ROUTING_PRECEDENCE = Object.freeze(["explicit", "host", "capability", "fallback"] as const);

export type ProtocolVersion = typeof LEGACY_VERSION | typeof STATELESS_VERSION;
export type Metadata = Readonly<Record<string, unknown>>;

export interface Implementation {
  name: string;
  version: string;
}

export interface ClientCapabilities extends Metadata {
  elicitation?: { form?: Metadata; url?: Metadata };
  extensions?: Readonly<Record<string, Metadata>>;
  experimental?: Readonly<Record<string, Metadata>>;
}

export interface ServerCapabilities extends Metadata {
  resources?: Metadata;
  tools?: Metadata;
  experimental?: Readonly<Record<string, Metadata>>;
  extensions?: Readonly<Record<string, Metadata>>;
}

export interface InitializeRequest {
  method: "initialize";
  params: {
    protocolVersion: string;
    clientInfo: Implementation;
    capabilities: ClientCapabilities;
  };
}

export interface InitializeResult {
  protocolVersion: typeof LEGACY_VERSION;
  serverInfo: Implementation;
  capabilities: ServerCapabilities;
}

export interface RequestMeta extends Metadata {
  [PROTOCOL_VERSION]: typeof STATELESS_VERSION;
  [CLIENT_CAPABILITIES]: ClientCapabilities;
  [CLIENT_INFO]?: Implementation;
}

export interface StatelessRequest {
  method: string;
  params: Metadata & {
    _meta: RequestMeta;
    requestState?: string;
    inputResponses?: Readonly<Record<string, Metadata>>;
  };
}

export interface DiscoverResult {
  resultType: "complete";
  supportedVersions: readonly ProtocolVersion[];
  capabilities: ServerCapabilities;
  _meta: { [SERVER_INFO]: Implementation };
  ttlMs: number;
  cacheScope: "private" | "public";
}

export interface ConfirmRequest {
  method: "elicitation/create";
  params: {
    mode: "form";
    message: string;
    requestedSchema: {
      type: "object";
      properties: { confirm: { type: "boolean"; default: false } };
      required: ["confirm"];
    };
  };
}

export interface InputRequiredResult {
  resultType: "input_required";
  inputRequests: { confirm: ConfirmRequest };
  requestState: string;
}

export interface HostIdentity {
  host: string;
  version: string;
  entrypoint: string;
}

export interface HostProfile extends HostIdentity {
  features: Readonly<Record<string, boolean>>;
}

export type CspDirective = "resourceDomains" | "connectDomains" | "frameDomains" | "baseUriDomains";
export type AppCsp = Readonly<Partial<Record<CspDirective, readonly string[]>>>;
export type CspProfile = "antigravity" | "codex" | "universal";

export interface CspCase {
  profile: CspProfile;
  requested: AppCsp;
  expected: AppCsp;
}

export type ResourceUri = `ui://${string}`;

export interface AppHtmlSnapshot {
  readonly html: string;
  readonly build: string;
  readonly uiSha256: string;
  readonly bytes: number;
}

export interface AppSurface {
  readonly resource: Readonly<{ uri: ResourceUri; name: string; mimeType: typeof APP_MIME_TYPE }>;
  readonly toolMeta: { readonly ui: { readonly resourceUri: ResourceUri } };
  readonly capabilities: { readonly resources: Metadata };
  readonly build: string;
  readonly uiSha256: string;
  read(options?: {
    profile?: CspProfile;
    csp?: AppCsp;
    prefersBorder?: boolean;
    protocolVersion?: ProtocolVersion;
  }): {
    resultType?: "complete";
    ttlMs?: number;
    cacheScope?: "private";
    contents: [{
      uri: ResourceUri;
      mimeType: typeof APP_MIME_TYPE;
      text: string;
      _meta: { ui: { csp: AppCsp; prefersBorder?: boolean } };
    }];
  };
}

export { VersionConflictError, type CallToolOptions } from "./version.js";
export {
  buildDeepLinkUrl, decodeDeepLinkState, DeepLinkError, encodeDeepLinkState, parseDeepLinkUrl,
  type DeepLinkState,
} from "./deeplink.js";
