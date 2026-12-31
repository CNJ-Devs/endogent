import {
  APP_EXTENSION, APP_MIME_TYPE, type HostProfile, type Metadata, type ROUTING_PRECEDENCE,
} from "../contracts/index.js";
import { antigravityProfile } from "./antigravity.js";
import { claudeProfile, isClaudeDesktopAgent, supportsClaudeChannel } from "./claude.js";
import { codexProfile } from "./codex.js";
import { cursorProfile, isCursorClient } from "./cursor.js";
import { isOpenCodeClient, opencodeProfile } from "./opencode.js";
import { capability, clientKey, embedded, profile, record } from "./shared.js";
import { isVSCodeClient, vscodeProfile } from "./vscode.js";

export type HostId = "antigravity" | "codex" | "claude" | "cursor" | "opencode" | "vscode" | "universal";

export interface HostHints {
  explicitHost?: string;
  clientInfo?: { name: string; version?: string };
  capabilities?: Metadata;
  env?: Readonly<Record<string, string | undefined>>;
  entrypoint?: string;
}

export interface HostDetection {
  host: HostId;
  source: typeof ROUTING_PRECEDENCE[number];
}

export function normalizeHostId(name: string): HostId | undefined {
  const key = clientKey(name);
  if (/^(?:google)?antigravity(?:ide|cli)?$/.test(key)) return "antigravity";
  if (/^(?:openai)?codex(?:desktop|cli(?:rs)?|vscode)?$/.test(key)) return "codex";
  if (/^(?:openai)?chatgpt(?:web|desktop)?$/.test(key)) return "codex";
  if (/^(?:anthropic)?claude(?:ai|code|desktop|cli)?$/.test(key) || isClaudeDesktopAgent(name)) return "claude";
  if (isCursorClient(name)) return "cursor";
  if (isOpenCodeClient(name)) return "opencode";
  if (isVSCodeClient(name)) return "vscode";
  if (key === "universal") return "universal";
  return undefined;
}

function environmentHost(env: HostHints["env"]): HostId | undefined {
  if (!env) return undefined;
  if (env.ANTIGRAVITY || env.ANTIGRAVITY_CLI) return "antigravity";
  if (env.CODEX_THREAD_ID || env.CODEX_CLI || env.CODEX_SANDBOX) return "codex";
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return "claude";
  // Match active session signals only; static credentials like GROK_BUILD_API_KEY can exist in unrelated shells.
  if (env.CURSOR_TRACE_ID || env.CURSOR_AGENT || env.CURSOR_CLI ||
      env.GROK_BUILD_TRACE_ID || env.GROK_BUILD_AGENT || env.GROK_BUILD_CLI || env.GROK_BUILD_SESSION_ID) {
    return "cursor";
  }
  if (env.OPENCODE || env.OPENCODE_CLI || env.OPENCODE_CLIENT) return "opencode";
  if (env.VSCODE_CLI) return "vscode";
  return normalizeHostId(env.TERM_PROGRAM ?? "") ?? (env.VSCODE_PID || env.VSCODE_IPC_HOOK_CLI ? "vscode" : undefined);
}

function disabled(setting: Metadata) {
  return setting.enabled === false || setting.disabled === true;
}

function appSettings(capabilities: Metadata) {
  const ui = capability(capabilities, APP_EXTENSION);
  if (!ui || disabled(ui)) return undefined;
  const mimeTypes = Object.hasOwn(ui, "mimeTypes") ? ui.mimeTypes : undefined;
  if (mimeTypes !== undefined && !(Array.isArray(mimeTypes) && mimeTypes.includes(APP_MIME_TYPE))) return undefined;
  return { ui, hasAppMimeType: mimeTypes !== undefined };
}

export function detectHost({ explicitHost, clientInfo, capabilities = {}, env }: HostHints = {}): HostDetection {
  if (explicitHost !== undefined) {
    const host = normalizeHostId(explicitHost);
    if (!host) throw new RangeError("Unknown explicit host");
    return { host, source: "explicit" };
  }
  const host = normalizeHostId(clientInfo?.name ?? "") ?? environmentHost(env);
  if (host) return { host, source: "host" };
  if (capability(capabilities, "com.google.antigravity/ui")) return { host: "antigravity", source: "capability" };
  if (capability(capabilities, "openai/ui")) return { host: "codex", source: "capability" };
  if (supportsClaudeChannel(capabilities)) return { host: "claude", source: "capability" };
  return { host: "universal", source: appSettings(capabilities) ? "capability" : "fallback" };
}

/** The first entrypoint per host is its default. A "*" version applies across releases. */
export const HOST_PROFILES: readonly Readonly<HostProfile>[] = Object.freeze([
  antigravityProfile("aux_pane"), antigravityProfile("global"), antigravityProfile("cli"),
  codexProfile("thread"), codexProfile("global"), codexProfile("deepLink"), codexProfile("file"), codexProfile("cli"),
  claudeProfile("desktop"), claudeProfile("cli"),
  cursorProfile("ide"), cursorProfile("cli"),
  opencodeProfile("ide"), opencodeProfile("cli"),
  vscodeProfile("ide"), vscodeProfile("cli"),
  profile("universal", "embedded", "*", embedded), profile("universal", "cli"),
]);

function defaultEntrypoint(host: HostId, { explicitHost, clientInfo, env }: HostHints) {
  const primary = HOST_PROFILES.find(row => row.host === host)!.entrypoint;
  for (const name of [explicitHost, clientInfo?.name, env?.TERM_PROGRAM]) {
    if (!name || normalizeHostId(name) !== host) continue;
    if (isClaudeDesktopAgent(name)) return "desktop";
    const key = clientKey(name);
    if (key === host) continue;
    if (/(?:cli(?:rs)?|tui|claudecode|(?:cursor|grokbuild)agent)$/.test(key)) return "cli";
    if (/(?:ide|desktop|vscode|chatgpt(?:web)?)$/.test(key)) return primary;
  }
  if (env?.[host.toUpperCase() + "_CLI"] ||
      (host === "claude" && (env?.CLAUDECODE || env?.CLAUDE_CODE_ENTRYPOINT === "cli")) ||
      (host === "cursor" && (env?.CURSOR_AGENT || env?.GROK_BUILD_CLI || env?.GROK_BUILD_AGENT)) ||
      (host === "opencode" && env?.OPENCODE_CLIENT === "cli")) return "cli";
  return primary;
}

/** Profiles guide presentation and routing only. Authorize every operation on the server. */
export function resolveHostProfile(
  hints: HostHints = {}, versionProfiles: readonly HostProfile[] = [],
): Readonly<HostProfile> {
  const { host } = detectHost(hints);
  const clientHost = normalizeHostId(hints.clientInfo?.name ?? "");
  const version = clientHost && clientHost !== host ? "unknown" : hints.clientInfo?.version?.trim() || "unknown";
  const name = hints.entrypoint?.trim().toLowerCase() || defaultEntrypoint(host, hints);
  const entrypoint = host === "codex" && name === "deeplink" ? "deepLink" : name;
  const rows = [...versionProfiles, ...HOST_PROFILES].filter(row => row.host === host && row.entrypoint === entrypoint);
  const row = rows.find(candidate => candidate.version === version) ?? rows.find(candidate => candidate.version === "*");
  const capabilities = hints.capabilities ?? {};
  const app = appSettings(capabilities);
  if (!app || entrypoint === "cli" || !row || (!row.features.embedded && !app.hasAppMimeType)) {
    return profile(host, entrypoint, version);
  }

  const features = { ...row.features };
  features.embedded = true;
  for (const [key, signal] of [["sendMessage", "message"], ["updateModelContext", "updateModelContext"],
    ["openLink", "openLinks"]] as const) {
    for (const settings of [app.ui, capabilities]) {
      if (!Object.hasOwn(settings, signal)) continue;
      const value = settings[signal];
      features[key] = value === true || (record(value) && !disabled(value));
      if (!features[key]) break;
    }
  }
  return profile(host, entrypoint, version, features);
}
