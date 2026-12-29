import { clientKey, embedded, profile } from "./shared.js";
import { surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

export type OpenCodeEntrypoint = "ide" | "cli";

export function isOpenCodeClient(name: string) {
  return /^opencode(?:ai|ide|cli|desktop)?$/.test(clientKey(name));
}

export function opencodeProfile(entrypoint: OpenCodeEntrypoint, version?: string) {
  return profile("opencode", entrypoint, version, entrypoint === "ide" ? embedded : {});
}

export function defineOpenCodeSurfaceMeta(options: SurfaceMetaOptions) {
  return surfaceMeta(options);
}
