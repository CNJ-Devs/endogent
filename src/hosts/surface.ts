import type { AppCsp, CspDirective, ResourceUri } from "../contracts/index.js";
import { record } from "./shared.js";

export interface SurfaceMetaOptions {
  resourceUri: ResourceUri;
  csp?: AppCsp;
}

function bareOrigin(value: string) {
  // Check the raw authority first. URL parsing can erase paths and control characters.
  const match = /^(?:https?|wss?):\/\/([a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.exec(value);
  if (!match || match[0] !== value || !URL.canParse(value)) return false;
  const host = match[1]!;
  return host.startsWith("[") || host.split(".").every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

const directives: readonly CspDirective[] = ["connectDomains", "resourceDomains", "frameDomains", "baseUriDomains"];

function validateCsp(input: AppCsp, allowBlob: boolean): AppCsp {
  if (!record(input) || Object.keys(input).some(key => !directives.some(directive => directive === key))) {
    throw new TypeError("Expected MCP Apps CSP directives");
  }
  const csp: Partial<Record<CspDirective, string[]>> = {};
  for (const key of directives) {
    const list = input[key];
    if (list === undefined) continue;
    if (!Array.isArray(list)) throw new TypeError(`Expected an array for ${key}`);
    const origins = new Set<string>();
    for (const value of list) {
      if (typeof value !== "string" || !(bareOrigin(value) ||
        (allowBlob && key === "resourceDomains" && value === "blob:"))) {
        throw new TypeError(`Invalid CSP origin in ${key}`);
      }
      origins.add(value);
    }
    csp[key] = [...origins];
  }
  return csp;
}

export function surfaceMeta({ resourceUri, csp }: SurfaceMetaOptions, allowBlob = false) {
  if (!resourceUri.startsWith("ui://") || !new URL(resourceUri).host) {
    throw new TypeError("Expected a ui:// resource");
  }
  return { ui: { resourceUri, ...(csp !== undefined && { csp: validateCsp(csp, allowBlob) }) } };
}

export function surfaceEntrypoints<T extends string>(values: readonly T[], supported: readonly T[]): T[] {
  if (!Array.isArray(values) || !values.length) {
    throw new RangeError("Expected supported surface entrypoints");
  }
  const entries = [...new Set<T>(values)];
  if (entries.some(value => !supported.includes(value))) throw new RangeError("Unsupported surface entrypoint");
  return entries;
}
