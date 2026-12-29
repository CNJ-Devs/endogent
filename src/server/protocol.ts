import {
  APP_EXTENSION, CLIENT_CAPABILITIES, CLIENT_INFO, LEGACY_VERSION, PROTOCOL_VERSION,
  SERVER_INFO, STATELESS_VERSION,
  type ClientCapabilities, type DiscoverResult, type Implementation,
  type InitializeResult, type Metadata, type ProtocolVersion, type ServerCapabilities,
} from "../contracts/index.js";
import schema from "../contracts/mcp.schema.json" with { type: "json" };
import { isVersion } from "../contracts/version.js";

const extensionId = new RegExp(schema.$defs.extensions.propertyNames.pattern, "u");

export function isRecord(value: unknown): value is Metadata {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function implementation(value: unknown): Implementation {
  if (!isRecord(value) || typeof value.name !== "string" || typeof value.version !== "string") {
    throw new TypeError("Invalid MCP client information");
  }
  return { name: value.name, version: value.version };
}

function capabilities(value: unknown): ClientCapabilities {
  if (!isRecord(value)) throw new TypeError("Expected MCP client capabilities");
  const parsed = { ...value };
  if (Object.hasOwn(value, "elicitation")) {
    const settings = value.elicitation;
    if (!isRecord(settings)) throw new TypeError("Invalid elicitation capability");
    for (const mode of ["form", "url"]) {
      if (Object.hasOwn(settings, mode) && !isRecord(settings[mode])) {
        throw new TypeError(`Invalid elicitation ${mode} settings`);
      }
    }
  }
  for (const key of ["extensions", "experimental"]) {
    if (!Object.hasOwn(value, key)) continue;
    const settings = value[key];
    if (!isRecord(settings)) throw new TypeError(`Invalid ${key} capability`);
    for (const [id, options] of Object.entries(settings)) {
      if (key === "extensions" && !extensionId.test(id)) throw new TypeError("Invalid MCP extension identifier");
      if (id === APP_EXTENSION && options === true) {
        // Older proxies advertise UI support as a flag instead of a settings object.
        parsed[key] = { ...settings, [id]: {} };
      } else if (!isRecord(options)) {
        throw new TypeError(`Invalid ${key} settings`);
      }
    }
  }
  return parsed;
}

export class UnsupportedProtocolVersionError extends Error {
  readonly code = -32022;
  readonly data;

  constructor(requested: string) {
    super("Unsupported protocol version");
    this.data = { requested, supported: [STATELESS_VERSION, LEGACY_VERSION] };
  }
}

export interface ProtocolContext {
  readonly expectedVersion?: string;
  readonly protocolVersion: ProtocolVersion;
  readonly method: string;
  readonly clientInfo?: Implementation;
  readonly capabilities: ClientCapabilities;
  readonly requestState?: unknown;
  readonly inputResponses?: unknown;
}

/** Allocate one resolver per legacy session. Modern calls never read or update its handshake. */
export function createProtocolResolver() {
  let legacy: { clientInfo: Implementation; capabilities: ClientCapabilities } | undefined;

  return ({ method, params = {} }: { method: string; params?: unknown }): ProtocolContext => {
    if (typeof method !== "string" || !method || !isRecord(params)) throw new TypeError("Invalid MCP request");
    const meta = params._meta === undefined ? {} : params._meta;
    if (!isRecord(meta)) throw new TypeError("Invalid MCP request metadata");
    const versionContext: { expectedVersion?: string } = {};
    if (method === "tools/call" && Object.hasOwn(meta, "expectedVersion")) {
      if (!isVersion(meta.expectedVersion)) throw new TypeError("Invalid expectedVersion");
      versionContext.expectedVersion = meta.expectedVersion;
    }
    const modern = [PROTOCOL_VERSION, CLIENT_CAPABILITIES, CLIENT_INFO].some(key => Object.hasOwn(meta, key));

    if (method === "initialize") {
      if (modern) throw new TypeError("initialize cannot use per-request negotiation");
      const version = params.protocolVersion;
      if (typeof version !== "string" || !version) throw new TypeError("Missing MCP protocol version");
      // A legacy handshake counteroffers our supported revision. The client can then disconnect.
      legacy = {
        clientInfo: implementation(params.clientInfo),
        capabilities: structuredClone(capabilities(params.capabilities)),
      };
    } else if (modern || method === "server/discover" || "inputResponses" in params || "requestState" in params) {
      const version = meta[PROTOCOL_VERSION];
      if (typeof version !== "string") throw new TypeError("Missing per-request MCP protocol version");
      if (version !== STATELESS_VERSION) throw new UnsupportedProtocolVersionError(version);
      if ("requestState" in params && typeof params.requestState !== "string") {
        throw new TypeError("Invalid MCP request state");
      }
      if ("inputResponses" in params && (!isRecord(params.inputResponses) ||
          !Object.values(params.inputResponses).every(isRecord))) {
        throw new TypeError("Invalid MCP input responses");
      }
      return {
        method,
        protocolVersion: version,
        ...versionContext,
        capabilities: capabilities(meta[CLIENT_CAPABILITIES]),
        ...(Object.hasOwn(meta, CLIENT_INFO) && { clientInfo: implementation(meta[CLIENT_INFO]) }),
        ...(Object.hasOwn(params, "requestState") && { requestState: params.requestState }),
        ...(Object.hasOwn(params, "inputResponses") && { inputResponses: params.inputResponses }),
      };
    }

    if (!legacy) throw new TypeError("Expected initialize or per-request MCP metadata");
    return {
      method, protocolVersion: LEGACY_VERSION, ...structuredClone(legacy),
      ...versionContext,
    };
  };
}

export function handshakeResult(
  context: ProtocolContext,
  server: { serverInfo: Implementation; capabilities: ServerCapabilities },
): InitializeResult | DiscoverResult {
  if (context.method === "initialize" && context.protocolVersion === LEGACY_VERSION) {
    return { protocolVersion: LEGACY_VERSION, serverInfo: server.serverInfo, capabilities: server.capabilities };
  }
  if (context.method === "server/discover" && context.protocolVersion === STATELESS_VERSION) {
    return {
      resultType: "complete",
      supportedVersions: [STATELESS_VERSION, LEGACY_VERSION],
      capabilities: server.capabilities,
      _meta: { [SERVER_INFO]: server.serverInfo },
      ttlMs: 0,
      cacheScope: "private",
    };
  }
  throw new TypeError("Expected initialize or server/discover");
}
