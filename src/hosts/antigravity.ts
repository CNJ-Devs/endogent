import { conversation, embedded, profile } from "./shared.js";
import { surfaceEntrypoints, surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

export type AntigravitySurfaceEntrypoint =
  | { type: "aux_pane"; title?: string; hideFloatingComposer?: boolean }
  | { type: "global"; title?: string };
export type AntigravityEntrypoint = AntigravitySurfaceEntrypoint["type"] | "cli";

export function antigravityProfile(entrypoint: AntigravityEntrypoint, version?: string) {
  return profile("antigravity", entrypoint, version,
    entrypoint === "aux_pane" ? conversation : entrypoint === "global" ? embedded : {});
}

export interface AntigravitySurfaceOptions extends SurfaceMetaOptions {
  entrypoints?: readonly (AntigravitySurfaceEntrypoint | AntigravitySurfaceEntrypoint["type"])[];
  label?: string;
  description?: string;
  group?: string;
  /** Default for aux_pane entries that omit their own setting. */
  hideFloatingComposer?: boolean;
}

export function defineAntigravitySurfaceMeta(options: AntigravitySurfaceOptions) {
  const { entrypoints = ["aux_pane"], label, description, group, hideFloatingComposer } = options;
  if ([label, description, group].some(value => value !== undefined && typeof value !== "string")) {
    throw new TypeError("Expected string Antigravity descriptors");
  }
  if (hideFloatingComposer !== undefined && typeof hideFloatingComposer !== "boolean") {
    throw new TypeError("Expected a boolean hideFloatingComposer");
  }
  return {
    ...surfaceMeta(options),
    "com.google.antigravity/ui": {
      entrypoints: surfaceEntrypoints<AntigravitySurfaceEntrypoint>(entrypoints, entry => {
        const { type, title, hideFloatingComposer: hide = hideFloatingComposer } = entry;
        if (type !== "aux_pane" && type !== "global") throw new RangeError("Unsupported Antigravity entrypoint");
        if (title !== undefined && typeof title !== "string") throw new TypeError("Expected a string title");
        if (hide !== undefined && typeof hide !== "boolean") throw new TypeError("Expected a boolean hideFloatingComposer");
        return {
          type, ...(title !== undefined && { title }),
          ...(type === "aux_pane" && hide !== undefined && { hideFloatingComposer: hide }),
        };
      }),
      ...(label !== undefined && { label }),
      ...(description !== undefined && { description }),
      ...(group !== undefined && { group }),
    },
  };
}
