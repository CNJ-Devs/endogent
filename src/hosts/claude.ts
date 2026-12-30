import type { Metadata } from "../contracts/index.js";
import { capability, conversation, profile } from "./shared.js";
import { surfaceMeta, type SurfaceMetaOptions } from "./surface.js";

export type ClaudeEntrypoint = "desktop" | "cli";

// The Desktop Code tab appends the MCP server name, which can itself end in "cli".
export function isClaudeDesktopAgent(name: string) {
  return /^local-agent-mode-\S+$/i.test(name.trim());
}

export function claudeProfile(entrypoint: ClaudeEntrypoint, version?: string) {
  return profile("claude", entrypoint, version, entrypoint === "desktop" ? conversation : {});
}

export function supportsClaudeChannel(capabilities: Metadata = {}) {
  const channel = capability(capabilities, "claude/channel");
  return channel !== undefined && channel.enabled !== false && channel.disabled !== true;
}

export function defineClaudeSurfaceMeta(options: SurfaceMetaOptions) {
  return surfaceMeta(options);
}
