import type { HostProfile, Metadata } from "../contracts/index.js";

export const embedded = { embedded: true, openLink: true, respectsVisibility: true };
export const conversation = { ...embedded, sendMessage: true, updateModelContext: true, preservesConversation: true };

export function profile(
  host: string, entrypoint: string, version?: string, features: HostProfile["features"] = {},
): Readonly<HostProfile> {
  return Object.freeze({
    host, entrypoint, version: version?.trim() || "*",
    features: Object.freeze({
      embedded: false, sendMessage: false, updateModelContext: false, openLink: false, respectsVisibility: false,
      preservesConversation: false, webMcp: false, openaiWidget: false, ...features,
    }),
  });
}

export function clientKey(name: string) {
  return name.trim().toLowerCase().replace(/[\s._-]+/g, "");
}

export function record(value: unknown): value is Metadata {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Proxies may relocate a declaration. A negative current setting supersedes all legacy aliases.
export function capability(capabilities: Metadata, key: string): Metadata | undefined {
  for (const source of [capabilities.extensions, capabilities.experimental, capabilities]) {
    if (!record(source) || !Object.hasOwn(source, key)) continue;
    const setting = source[key];
    if (setting === true) return {};
    return record(setting) ? setting : undefined;
  }
  return undefined;
}
