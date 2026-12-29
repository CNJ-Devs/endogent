import type { Metadata } from "../contracts/index.js";
import { capability, conversation, profile } from "./shared.js";
import { surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

export type ClaudeEntrypoint = "desktop" | "cli";

export function claudeProfile(entrypoint: ClaudeEntrypoint, version?: string) {
  return profile("claude", entrypoint, version, entrypoint === "desktop" ? conversation : {});
}

export function supportsClaudeChannel(capabilities: Metadata) {
  return capability(capabilities, "claude/channel") !== undefined;
}

export function defineClaudeSurfaceMeta(options: SurfaceMetaOptions) {
  return surfaceMeta(options);
}
