import {
  APP_EXTENSION, APP_MIME_TYPE, ROUTING_PRECEDENCE,
  type ClientCapabilities, type HostIdentity, type Metadata,
} from "../contracts/index.js";
import { isRecord } from "./protocol.js";

export function supportsApps(capabilities: Metadata): boolean {
  // Some proxies move this key. An explicit current declaration outranks older aliases.
  for (const source of [capabilities.extensions, capabilities.experimental, capabilities]) {
    if (!isRecord(source) || !Object.hasOwn(source, APP_EXTENSION)) continue;
    const setting = source[APP_EXTENSION];
    if (setting === true) return true;
    if (!isRecord(setting)) return false;
    const mimeTypes = Object.hasOwn(setting, "mimeTypes") ? setting.mimeTypes : undefined;
    return mimeTypes === undefined || (Array.isArray(mimeTypes) && mimeTypes.includes(APP_MIME_TYPE));
  }
  return false;
}

export interface HostSignals {
  identity?: HostIdentity;
  capabilities: ClientCapabilities;
}

export type Route = { id: string } & (
  | { tier: "host" | "capability"; match: (signals: HostSignals) => boolean | number }
  | { tier: "fallback" }
);

/** Host identity is a routing hint. It may describe a proxy and cannot establish trust. */
export function resolveRoute<T extends Route>(signals: HostSignals, routes: readonly T[], explicit?: string): T {
  if (explicit !== undefined) {
    const route = routes.find(candidate => candidate.id === explicit);
    if (!route) throw new RangeError("Unknown explicit route");
    return route;
  }
  for (const tier of ROUTING_PRECEDENCE) {
    if (tier === "explicit") continue;
    let best: T | undefined;
    let highest = 0;
    for (const route of routes) {
      if (route.tier !== tier) continue;
      if (route.tier === "fallback") return route;
      try {
        const value = route.match(structuredClone(signals));
        const score = value === true ? 1 : value;
        if (typeof score === "number" && Number.isFinite(score) && score > highest) {
          best = route;
          highest = score;
        }
      } catch {
        // A failing optional matcher must not suppress lower-priority routes.
      }
    }
    if (best) return best;
  }
  throw new RangeError("No matching route or fallback");
}
