import { conversation, embedded, profile } from "./shared.js";
import { surfaceEntrypoints, surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

const surfaces = ["aux_pane", "global"] as const;
export type AntigravityEntrypoint = typeof surfaces[number] | "cli";

export function antigravityProfile(entrypoint: AntigravityEntrypoint, version?: string) {
  return profile("antigravity", entrypoint, version,
    entrypoint === "aux_pane" ? conversation : entrypoint === "global" ? embedded : {});
}

export interface AntigravitySurfaceOptions extends SurfaceMetaOptions {
  entrypoints?: readonly (typeof surfaces[number])[];
  label?: string;
  description?: string;
  group?: string;
  hideFloatingComposer?: boolean;
}

export function defineAntigravitySurfaceMeta(options: AntigravitySurfaceOptions) {
  const { entrypoints = ["aux_pane"], label, description, group, hideFloatingComposer = false } = options;
  return {
    ...surfaceMeta(options),
    "com.google.antigravity/ui": {
      entrypoints: surfaceEntrypoints(entrypoints, surfaces),
      ...(label !== undefined && { label }),
      ...(description !== undefined && { description }),
      ...(group !== undefined && { group }),
      hideFloatingComposer,
    },
  };
}
