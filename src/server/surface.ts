import {
  APP_MIME_TYPE, MAX_RESOURCE_BYTES, MAX_TOOL_RESULT_BYTES, STATELESS_VERSION,
  type AppCsp, type AppHtmlSnapshot, type AppSurface, type CspDirective,
  type CspProfile, type ResourceUri,
} from "../contracts/index.js";

/** Visibility is UX-only. Some entrypoints ignore it. Authorize every call on the server. */
export function defineAppOnlyToolMeta(): { ui: { visibility: ["app"] } } {
  return { ui: { visibility: ["app"] } };
}

export function assertCallToolResultBudget<T extends { content: readonly unknown[] }>(result: T): T {
  // An oversized result can leave the embedded view waiting forever after receiving only tool input.
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_TOOL_RESULT_BYTES) {
    throw new RangeError("CallToolResult exceeds the 1 MiB budget");
  }
  return result;
}

const directives: readonly CspDirective[] = ["resourceDomains", "connectDomains", "frameDomains", "baseUriDomains"];

function bareOrigin(value: string): boolean {
  // URL alone would normalize away paths, credentials and control characters.
  const match = /^(?:https?|wss?):\/\/(?:\*\.)?([a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.exec(value);
  if (!match || match[0] !== value) return false;
  const host = match[1]!;
  if (!host.startsWith("[") && !host.split(".").every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return false;
  return URL.canParse(value);
}

export function compileCsp(profile: CspProfile, requested: AppCsp): AppCsp {
  const csp: Partial<Record<CspDirective, string[]>> = {};
  for (const key of directives) {
    const values = requested[key];
    if (!values) continue;
    const permitted = values.filter(value =>
      typeof value === "string" && (bareOrigin(value) ||
        (key === "resourceDomains" && profile === "codex" && value === "blob:")));
    csp[key] = [...new Set(permitted)];
  }
  return csp;
}

export function defineAppSurface(options: {
  name: string;
  uri: ResourceUri;
  snapshot: AppHtmlSnapshot;
}): AppSurface {
  const { name, uri, snapshot: { html, build, uiSha256 } } = options;
  if (!name.trim() || !uri.startsWith("ui://") || !new URL(uri).host) {
    throw new TypeError("Expected a named ui:// resource");
  }
  if (!html.trim() || Buffer.byteLength(html) > MAX_RESOURCE_BYTES) {
    throw new RangeError("Expected nonempty HTML within the 10 MiB budget");
  }

  const surface: AppSurface = {
    resource: Object.freeze({ name, uri, mimeType: APP_MIME_TYPE }),
    toolMeta: Object.freeze({ ui: Object.freeze({ resourceUri: uri }) }),
    capabilities: Object.freeze({ resources: Object.freeze({}) }),
    build,
    uiSha256,
    read({ profile = "universal", csp = {}, prefersBorder, protocolVersion } = {}) {
      const ui = { csp: compileCsp(profile, csp), ...(prefersBorder !== undefined && { prefersBorder }) };
      return {
        ...(protocolVersion === STATELESS_VERSION && {
          resultType: "complete" as const, ttlMs: 0, cacheScope: "private" as const,
        }),
        contents: [{ uri, mimeType: APP_MIME_TYPE, text: html, _meta: { ui } }],
      };
    },
  };
  return Object.freeze(surface);
}
