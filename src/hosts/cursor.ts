import { clientKey, embedded, profile } from "./shared.js";
import { surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

export type CursorEntrypoint = "ide" | "cli";

// Cursor rebranded to Grok Build; keep both aliases mapped to canonical "cursor" for downstream stability.
export function isCursorClient(name: string) {
  return /^(?:cursor|grokbuild)(?:ide|cli|tui|agent|vscode)?$/.test(clientKey(name));
}

export function cursorProfile(entrypoint: CursorEntrypoint, version?: string) {
  return profile("cursor", entrypoint, version, entrypoint === "ide" ? embedded : {});
}

export function defineCursorSurfaceMeta(options: SurfaceMetaOptions) {
  return surfaceMeta(options);
}
