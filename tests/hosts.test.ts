import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import schema from "../src/contracts/host.schema.json" with { type: "json" };
import { APP_EXTENSION, APP_MIME_TYPE, ROUTING_PRECEDENCE, type HostProfile } from "../src/contracts/index.js";
import {
  HOST_PROFILES, antigravityProfile, buildOpenAiNavigateNotification, claudeProfile, codexProfile,
  createOpenAiWindowBridge, createWebMcpBridge, cursorProfile, defineAntigravitySurfaceMeta, defineClaudeSurfaceMeta,
  defineCodexSurfaceMeta, defineCursorSurfaceMeta, defineOpenCodeSurfaceMeta, defineVSCodeSurfaceMeta, detectHost,
  isCursorClient, isOpenAiNavigateNotification, isOpenCodeClient, isVSCodeClient, normalizeHostId, opencodeProfile,
  resolveHostProfile, supportsClaudeChannel, vscodeProfile, type AntigravitySurfaceEntrypoint, type CodexSurfaceEntrypoint,
  type CodexSurfaceOptions, type OpenAiNavigateNotification, type WebMcpTool,
} from "../src/hosts/index.js";
import { supportsApps } from "../src/server/routing.js";
import { hostFixtures } from "../src/testing/index.js";

const apps = { extensions: { [APP_EXTENSION]: { mimeTypes: [APP_MIME_TYPE] } } };
const resourceUri = "ui://example/view.html";

function fromWire(value: unknown) {
  return JSON.parse(JSON.stringify(value));
}

describe("host, version and entrypoint profiles", () => {
  it("validates the complete, unique built-in matrix and golden entrypoint features", () => {
    const validate = new Ajv2020({ strict: true }).compile(schema);
    const matrix = { profiles: HOST_PROFILES, precedence: ROUTING_PRECEDENCE };
    expect(validate(matrix)).toBe(true);
    expect(validate({ ...matrix, profiles: [{ ...HOST_PROFILES[0], features: { embedded: 1 } }] })).toBe(false);
    expect(HOST_PROFILES.map(row => [row.host, row.version, row.entrypoint].join("/")).sort()).toEqual([
      "antigravity/*/aux_pane", "antigravity/*/cli", "antigravity/*/global",
      "claude/*/cli", "claude/*/desktop", "codex/*/cli", "codex/*/deepLink", "codex/*/file",
      "codex/*/global", "codex/*/thread",
      "cursor/*/cli", "cursor/*/ide", "opencode/*/cli", "opencode/*/ide", "universal/*/cli", "universal/*/embedded",
      "vscode/*/cli", "vscode/*/ide",
    ]);
    for (const { host, version, entrypoint, features } of hostFixtures.profiles) {
      expect(resolveHostProfile({ clientInfo: { name: host, version }, entrypoint, capabilities: apps }))
        .toMatchObject({ host, version, entrypoint, features });
    }
    for (const row of HOST_PROFILES) {
      expect(Object.isFrozen(row) && Object.isFrozen(row.features)).toBe(true);
      const hints = { clientInfo: { name: row.host, version: "1.2.3" }, entrypoint: row.entrypoint };
      expect(resolveHostProfile({ ...hints, capabilities: apps })).toEqual({ ...row, version: "1.2.3" });
      expect(resolveHostProfile(hints).features.embedded).toBe(false);
    }
  });

  it("distinguishes Antigravity conversation and global surfaces", () => {
    expect(antigravityProfile("aux_pane", "v2")).toMatchObject({
      host: "antigravity", entrypoint: "aux_pane", version: "v2",
      features: { embedded: true, sendMessage: true, updateModelContext: true, openLink: true, respectsVisibility: true },
    });
    expect(antigravityProfile("global").features).toMatchObject({
      embedded: true, openLink: true, respectsVisibility: true,
      sendMessage: false, updateModelContext: false, preservesConversation: false,
    });
  });

  it("retains Codex widget support across surfaces while only threads preserve conversation", () => {
    for (const entrypoint of ["thread", "global", "deepLink", "file"] as const) {
      const row = codexProfile(entrypoint, "0.3");
      expectTypeOf(row.features).toEqualTypeOf<HostProfile["features"]>();
      expect(row).toMatchObject({
        host: "codex", version: "0.3", entrypoint,
        features: { embedded: true, webMcp: true, openaiWidget: true, preservesConversation: entrypoint === "thread" },
      });
    }
  });

  it("preserves canonical deepLink spelling and version overrides for ChatGPT clients", () => {
    const clientInfo = { name: "ChatGPT Desktop", version: "2" };
    const row = codexProfile("deepLink", "2");
    const override = { ...row, features: { ...row.features, webMcp: false } };
    const hints = { clientInfo, entrypoint: " DEEPLINK ", capabilities: apps };
    expect(resolveHostProfile(hints, [override])).toEqual(override);
    expect(resolveHostProfile({ ...hints, capabilities: {} }).features.embedded).toBe(false);
    expect(resolveHostProfile({ ...hints, entrypoint: "file" })).toEqual(codexProfile("file", "2"));
  });

  it("keeps desktop and IDE surfaces distinct from every CLI", () => {
    for (const row of [claudeProfile("desktop"), cursorProfile("ide"), opencodeProfile("ide"), vscodeProfile("ide")]) {
      expect(row.features).toMatchObject({ embedded: true, respectsVisibility: true, openLink: true });
    }
    for (const factory of [antigravityProfile, codexProfile, claudeProfile, cursorProfile, opencodeProfile, vscodeProfile]) {
      expect(factory("cli", "1")).toMatchObject({
        entrypoint: "cli", version: "1",
        features: { embedded: false, respectsVisibility: false, webMcp: false, openaiWidget: false },
      });
    }
  });

  it("matches a version override only for its exact tuple, without mutating the defaults", () => {
    const row = codexProfile("thread", "1");
    const versions = [{ ...row, features: { ...row.features, webMcp: false } }];
    const resolve = (version: string, entrypoint: string) =>
      resolveHostProfile({ clientInfo: { name: "Codex", version }, entrypoint, capabilities: apps }, versions);
    expect(resolve("1", "thread").features.webMcp).toBe(false);
    expect(resolve("2", "thread").features.webMcp).toBe(true);
    expect(resolve("1", "global").features.webMcp).toBe(true);
    expect(resolve("1", "other").features.embedded).toBe(false);
    expect(codexProfile("thread", "1").features.webMcp).toBe(true);
    expect(resolveHostProfile({ clientInfo: { name: "Codex", version: "1" } }, versions).features.embedded).toBe(false);
    expect(resolveHostProfile({
      explicitHost: "codex", clientInfo: { name: "Cursor", version: "1" }, capabilities: apps,
    }, versions)).toMatchObject({ version: "unknown", features: { webMcp: true } });
    expect(resolveHostProfile({
      clientInfo: { name: "codex", version: "1" }, capabilities: apps,
    }, [codexProfile("thread"), ...versions]).features.webMcp).toBe(false);
  });
});

describe("host signals and negotiated capabilities", () => {
  it.each([
    [" Google Antigravity ", "antigravity", "aux_pane"], ["antigravity-cli", "antigravity", "cli"],
    ["codex_cli_rs", "codex", "cli"], ["OpenAI Codex", "codex", "thread"],
    ["chatgpt", "codex", "thread"], ["openai-chatgpt", "codex", "thread"],
    ["chatgpt-web", "codex", "thread"], ["chatgpt-desktop", "codex", "thread"],
    [" OpenAI.ChatGPT_Web ", "codex", "thread"], ["OpenAI ChatGPT Desktop", "codex", "thread"],
    ["Claude Desktop", "claude", "desktop"], ["claude-code", "claude", "cli"], ["claude-ai", "claude", "desktop"],
    ["local-agent-mode-marshai", "claude", "desktop"], ["local-agent-mode-visel", "claude", "desktop"],
    ["Cursor", "cursor", "ide"], ["Cursor IDE", "cursor", "ide"],
    ["cursor-cli", "cursor", "cli"], ["cursor-agent", "cursor", "cli"], ["Cursor-VSCode", "cursor", "ide"],
    ["Grok Build", "cursor", "ide"], ["grok-build", "cursor", "ide"], ["grokbuild", "cursor", "ide"],
    ["Grok Build IDE", "cursor", "ide"], ["grok-build-vscode", "cursor", "ide"],
    ["Grok Build CLI", "cursor", "cli"], ["Grok Build TUI", "cursor", "cli"], ["Grok Build Agent", "cursor", "cli"],
    ["OpenCode.AI", "opencode", "ide"], ["open_code_cli", "opencode", "cli"],
    ["VS Code", "vscode", "ide"], ["vscode-insiders", "vscode", "ide"],
    ["Visual Studio Code", "vscode", "ide"], ["Visual Studio Code - Insiders", "vscode", "ide"],
    ["GitHub Copilot", "vscode", "ide"], ["GitHub.copilot-chat", "vscode", "ide"],
    ["VS Code CLI", "vscode", "cli"], ["GitHub Copilot CLI", "vscode", "cli"],
  ])("normalizes %s", (name, host, entrypoint) => {
    expect(normalizeHostId(name)).toBe(host);
    expect(resolveHostProfile({ clientInfo: { name }, capabilities: apps })).toMatchObject({ host, entrypoint });
    expect(resolveHostProfile({ explicitHost: name, capabilities: apps })).toMatchObject({ host, entrypoint });
  });

  it("keeps Claude Desktop Code-tab server names independent of CLI hints and channel support", () => {
    const clientInfo = { name: "local-agent-mode-sample-cli", version: "1.0.0" };
    const hints = { clientInfo, capabilities: apps, env: { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" } };
    expect(detectHost(hints)).toEqual({ host: "claude", source: "host" });
    expect(resolveHostProfile(hints)).toEqual(claudeProfile("desktop", "1.0.0"));
    expect(resolveHostProfile({ ...hints, entrypoint: "cli" })).toEqual(claudeProfile("cli", "1.0.0"));
    expect(resolveHostProfile({ clientInfo }).features.embedded).toBe(false);
    expect(detectHost({ ...hints, explicitHost: "cursor" })).toEqual({ host: "cursor", source: "explicit" });
    for (const name of ["local-agent-mode", "local-agent-mode- ", "localagentmode-app", "other-local-agent-mode-app"]) {
      expect(normalizeHostId(name)).toBeUndefined();
    }
  });

  it("bounds VS Code aliases and keeps inherited editor hints below more specific host signals", () => {
    expect(isVSCodeClient("VS Code - Insiders")).toBe(true);
    for (const name of ["code", "copilot", "vscode-proxy", "other-github-copilot", "Cursor-VSCode", "codex-vscode"]) {
      expect(isVSCodeClient(name)).toBe(false);
    }
    expect(normalizeHostId("Cursor-VSCode")).toBe("cursor");
    expect(normalizeHostId("codex-vscode")).toBe("codex");
    for (const env of [{ TERM_PROGRAM: "vscode" }, { VSCODE_PID: "1" }, { VSCODE_IPC_HOOK_CLI: "socket" }]) {
      expect(resolveHostProfile({ env, capabilities: apps })).toMatchObject({ host: "vscode", entrypoint: "ide" });
      expect(detectHost({ env: { ...env, CURSOR_TRACE_ID: "trace" } }).host).toBe("cursor");
      expect(detectHost({ env: { ...env, TERM_PROGRAM: "Cursor" } }).host).toBe("cursor");
      expect(detectHost({ clientInfo: { name: "OpenCode" }, env }).host).toBe("opencode");
    }
    expect(resolveHostProfile({ env: { VSCODE_CLI: "1", TERM_PROGRAM: "vscode" }, capabilities: apps }))
      .toMatchObject({ host: "vscode", entrypoint: "cli", features: { embedded: false } });
    expect(resolveHostProfile({ explicitHost: "vscode", clientInfo: { name: "GitHub Copilot CLI" }, capabilities: apps }))
      .toMatchObject({ host: "vscode", entrypoint: "cli", features: { embedded: false } });
  });

  it("bounds ChatGPT aliases and prioritizes the client over supplied CLI hints", () => {
    for (const name of ["chat", "gpt", "my-chatgpt", "chatgpt-proxy", "not-openai-chatgpt-web", "chatgpt-cli"]) {
      expect(normalizeHostId(name)).toBeUndefined();
    }
    const env = { CODEX_CLI: "1" };
    for (const name of ["chatgpt", "chatgpt-web", "openai-chatgpt-desktop"]) {
      expect(resolveHostProfile({ clientInfo: { name }, env, capabilities: apps }))
        .toMatchObject({ host: "codex", entrypoint: "thread", features: { embedded: true } });
    }
    expect(detectHost({ env: { TERM_PROGRAM: "ChatGPT Web" } })).toEqual({ host: "codex", source: "host" });
    expect(detectHost({ explicitHost: "cursor", clientInfo: { name: "chatgpt" } }).host).toBe("cursor");
  });

  it("recognizes Grok Build aliases and active session signals without matching static API keys or unrelated grok tools", () => {
    for (const name of [
      "Cursor", "cursor-ide", "cursor-cli", "cursor-agent", "Cursor-VSCode", "Cursor TUI",
      "Grok Build", "grok-build", "grok_build", "grok.build", "grokbuild",
      "Grok Build IDE", "Grok Build CLI", "Grok Build TUI", "Grok Build Agent", "grok-build-vscode",
    ]) {
      expect(isCursorClient(name)).toBe(true);
      expect(normalizeHostId(name)).toBe("cursor");
      expect(detectHost({ clientInfo: { name } })).toEqual({ host: "cursor", source: "host" });
    }
    expect(isVSCodeClient("grok-build-vscode")).toBe(false);

    for (const name of [
      "grok", "grok-chat", "my-grok-tool", "my-grok-build", "grok-build-proxy", "grokbuilder", "grok-code",
    ]) {
      expect(isCursorClient(name)).toBe(false);
      expect(normalizeHostId(name)).toBeUndefined();
      expect(detectHost({ clientInfo: { name } })).toEqual({ host: "universal", source: "fallback" });
      expect(() => detectHost({ explicitHost: name })).toThrow(RangeError);
    }

    for (const env of [{ GROK_BUILD_TRACE_ID: "trace-1" }, { GROK_BUILD_SESSION_ID: "session-1" }]) {
      expect(detectHost({ env })).toEqual({ host: "cursor", source: "host" });
      expect(resolveHostProfile({ env, capabilities: apps })).toEqual(cursorProfile("ide", "unknown"));
      expect(detectHost({ env: { ...env, TERM_PROGRAM: "vscode", VSCODE_PID: "1" } })).toEqual({
        host: "cursor", source: "host",
      });
    }

    for (const env of [
      { GROK_BUILD_CLI: "1" }, { GROK_BUILD_AGENT: "1" },
      { GROK_BUILD_TRACE_ID: "trace-1", GROK_BUILD_CLI: "1" },
      { GROK_BUILD_SESSION_ID: "session-1", GROK_BUILD_AGENT: "1" },
      { TERM_PROGRAM: "vscode", GROK_BUILD_AGENT: "1", VSCODE_PID: "1" },
    ]) {
      expect(detectHost({ env })).toEqual({ host: "cursor", source: "host" });
      expect(resolveHostProfile({ env, capabilities: apps })).toEqual(cursorProfile("cli", "unknown"));
    }

    expect(resolveHostProfile({ env: { TERM_PROGRAM: "Grok Build", VSCODE_PID: "1" }, capabilities: apps }))
      .toEqual(cursorProfile("ide", "unknown"));
    for (const term of ["Grok Build CLI", "Grok Build TUI", "Grok Build Agent"]) {
      expect(resolveHostProfile({ env: { TERM_PROGRAM: term, VSCODE_PID: "1" }, capabilities: apps }))
        .toEqual(cursorProfile("cli", "unknown"));
    }

    expect(resolveHostProfile({
      clientInfo: { name: "Grok Build", version: "3.37.9" }, env: { GROK_BUILD_TRACE_ID: "trace-1" }, capabilities: apps,
    })).toEqual(cursorProfile("ide", "3.37.9"));
    expect(resolveHostProfile({
      clientInfo: { name: "Grok Build", version: "3.37.9" }, env: { GROK_BUILD_CLI: "1" }, capabilities: apps,
    })).toEqual(cursorProfile("cli", "3.37.9"));
    expect(resolveHostProfile({
      clientInfo: { name: "Grok Build IDE", version: "3.37.9" }, env: { GROK_BUILD_CLI: "1" }, capabilities: apps,
    })).toEqual(cursorProfile("ide", "3.37.9"));
    expect(resolveHostProfile({
      explicitHost: "Grok Build", clientInfo: { name: "Grok Build TUI", version: "3.37.9" }, capabilities: apps,
    })).toEqual(cursorProfile("cli", "3.37.9"));
    expect(resolveHostProfile({
      explicitHost: "cursor", clientInfo: { name: "Grok Build Agent", version: "3.37.9" }, capabilities: apps,
    })).toEqual(cursorProfile("cli", "3.37.9"));

    for (const env of [{ GROK_BUILD_API_KEY: "xai-key" }, { CURSOR_API_KEY: "cursor-key" }]) {
      expect(detectHost({ env })).toEqual({ host: "universal", source: "fallback" });
      expect(resolveHostProfile({ env, capabilities: apps })).toMatchObject({ host: "universal", entrypoint: "embedded" });
      expect(detectHost({ env: { ...env, VSCODE_PID: "1" } })).toEqual({ host: "vscode", source: "host" });
    }
    vi.stubEnv("GROK_BUILD_TRACE_ID", "ambient-trace");
    vi.stubEnv("GROK_BUILD_API_KEY", "ambient-key");
    try {
      expect(detectHost()).toEqual({ host: "universal", source: "fallback" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses bounded adapter identifiers and only the environment supplied by the caller", () => {
    expect(isCursorClient("Cursor-VSCode")).toBe(true);
    expect(isOpenCodeClient("Open Code")).toBe(true);
    expect(isCursorClient("cursorless")).toBe(false);
    expect(isOpenCodeClient("not-opencode")).toBe(false);
    vi.stubEnv("CODEX_THREAD_ID", "ambient");
    try {
      expect(detectHost()).toEqual({ host: "universal", source: "fallback" });
      expect(detectHost({ env: {} })).toEqual({ host: "universal", source: "fallback" });
      expect(detectHost({ env: { CODEX_THREAD_ID: "supplied" } })).toEqual({ host: "codex", source: "host" });
      expect(detectHost({ env: { TERM_PROGRAM: "Cursor" } }).host).toBe("cursor");
      expect(detectHost({ env: { OPENCODE: "1" } }).host).toBe("opencode");
      expect(resolveHostProfile({ env: { CLAUDECODE: "1" }, capabilities: apps }).entrypoint).toBe("cli");
      expect(resolveHostProfile({ env: { OPENCODE_CLIENT: "cli" }, capabilities: apps }).features.embedded).toBe(false);
      expect(resolveHostProfile({ env: { TERM_PROGRAM: "Cursor CLI" }, capabilities: apps }).entrypoint).toBe("cli");
      expect(resolveHostProfile({
        clientInfo: { name: "Claude Desktop" }, env: { CLAUDECODE: "1" }, capabilities: apps,
      }).entrypoint).toBe("desktop");
      expect(resolveHostProfile({ env: { ANTIGRAVITY_CLI: "1" }, entrypoint: "global" }).entrypoint).toBe("global");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("resolves explicit, client or environment, capability and fallback tiers in order", () => {
    const capabilities = { ...apps, experimental: { "claude/channel": {} } };
    const env = { CURSOR_TRACE_ID: "trace" };
    const clientInfo = { name: "Antigravity", version: "1" };
    expect(detectHost({ explicitHost: "Codex", clientInfo, env, capabilities })).toEqual({ host: "codex", source: "explicit" });
    expect(detectHost({ explicitHost: "universal", clientInfo, env, capabilities }).host).toBe("universal");
    expect(() => detectHost({ explicitHost: "typo", capabilities })).toThrow(RangeError);
    expect(detectHost({ clientInfo, env, capabilities })).toEqual({ host: "antigravity", source: "host" });
    expect(detectHost({ env, capabilities })).toEqual({ host: "cursor", source: "host" });
    expect(detectHost({ capabilities })).toEqual({ host: "claude", source: "capability" });
    expect(detectHost({ capabilities: { "openai/ui": {} } }).host).toBe("codex");
    expect(detectHost({ capabilities: { extensions: { "com.google.antigravity/ui": {} } } }).host).toBe("antigravity");
    expect(detectHost({ capabilities: apps })).toEqual({ host: "universal", source: "capability" });
    expect(detectHost({ clientInfo: { name: "proxy" } })).toEqual({ host: "universal", source: "fallback" });
    expect(resolveHostProfile({ capabilities: apps }).features.embedded).toBe(true);
    expect(resolveHostProfile({ capabilities: { "openai/ui": {} } }).features.embedded).toBe(false);
  });

  it("matches server UI negotiation including MIME selection, legacy flags and negative precedence", () => {
    for (const capabilities of [
      {}, apps, { [APP_EXTENSION]: {} }, { [APP_EXTENSION]: { mimeTypes: undefined } },
      { experimental: { [APP_EXTENSION]: true } },
      { extensions: { [APP_EXTENSION]: true } }, { experimental: { [APP_EXTENSION]: { mimeTypes: [] } } },
      ...[false, null, [], "yes", { mimeTypes: "text/html" }, { mimeTypes: ["text/html"] }].map(value => ({
        extensions: { [APP_EXTENSION]: value }, experimental: { [APP_EXTENSION]: {} }, [APP_EXTENSION]: true,
      })),
    ]) {
      const row = resolveHostProfile({ explicitHost: "codex", entrypoint: "thread", capabilities });
      expect(row.features.embedded).toBe(supportsApps(capabilities));
      if (!row.features.embedded) expect(Object.values(row.features).some(Boolean)).toBe(false);
    }
  });

  it.each(["cursor", "vscode", "universal"])("negotiates advertised UI operations on %s while keeping CLI off", explicitHost => {
    const ui = { mimeTypes: ["text/html", APP_MIME_TYPE], message: { text: {} }, updateModelContext: true, openLinks: {} };
    const extension = { [APP_EXTENSION]: ui };
    for (const capabilities of [{ extensions: extension }, { experimental: extension }, extension]) {
      const hints = { explicitHost, capabilities };
      expect(resolveHostProfile(hints).features).toMatchObject({
        embedded: true, sendMessage: true, updateModelContext: true, openLink: true, preservesConversation: false,
      });
      expect(Object.values(resolveHostProfile({ ...hints, entrypoint: "cli" }).features).some(Boolean)).toBe(false);
    }
    expect(resolveHostProfile({ explicitHost, capabilities: apps }).features)
      .toMatchObject({ sendMessage: false, updateModelContext: false, openLink: true });
  });

  it("lets explicit MIME and link support override a conservative version row independently", () => {
    const clientInfo = { name: "VS Code", version: "1" };
    const row = { ...vscodeProfile("ide", "1"), features: { embedded: false, openLink: false } };
    const resolve = (ui: object) =>
      resolveHostProfile({ clientInfo, capabilities: { [APP_EXTENSION]: ui } }, [row]).features;
    expect(resolve({})).toMatchObject({ embedded: false, openLink: false });
    expect(resolve({ mimeTypes: [APP_MIME_TYPE] })).toMatchObject({ embedded: true, openLink: false });
    expect(resolve({ mimeTypes: [APP_MIME_TYPE], openLinks: true })).toMatchObject({ embedded: true, openLink: true });
    expect(row.features).toEqual({ embedded: false, openLink: false });
  });

  it("honors denials in either location and leaves unspecified operations at their defaults", () => {
    const capabilities = { [APP_EXTENSION]: { message: false, openLinks: null }, updateModelContext: false };
    expect(resolveHostProfile({ explicitHost: "antigravity", capabilities }).features).toMatchObject({
      embedded: true, sendMessage: false, updateModelContext: false, openLink: false,
    });
    expect(resolveHostProfile({
      explicitHost: "antigravity", entrypoint: "global",
      capabilities: { [APP_EXTENSION]: { message: {}, updateModelContext: {} } },
    }).features).toMatchObject({ sendMessage: true, updateModelContext: true, preservesConversation: false });
    for (const denied of [false, null, [], "yes", { enabled: false }, { disabled: true }]) {
      const extension = { [APP_EXTENSION]: { message: denied, updateModelContext: {}, openLinks: denied } };
      expect(resolveHostProfile({
        explicitHost: "claude", capabilities: { extensions: extension, message: true, updateModelContext: denied },
      }).features).toMatchObject({ embedded: true, sendMessage: false, updateModelContext: false, openLink: false });
    }
    expect(resolveHostProfile({
      explicitHost: "cursor", capabilities: { [APP_EXTENSION]: true, message: true, updateModelContext: {} },
    }).features).toMatchObject({ sendMessage: true, updateModelContext: true, openLink: true });
  });

  it("never revives a disabled or incompatible current declaration through operation flags or aliases", () => {
    const operations = { message: true, updateModelContext: true, openLinks: true };
    for (const value of [false, { enabled: false }, { disabled: true }, { ...operations, mimeTypes: ["text/html"] }]) {
      const capabilities = { extensions: { [APP_EXTENSION]: value }, [APP_EXTENSION]: operations, ...operations };
      expect(Object.values(resolveHostProfile({ explicitHost: "vscode", capabilities }).features).some(Boolean)).toBe(false);
    }
  });

  it("probes Claude channel declarations independently of app support", () => {
    expect(supportsClaudeChannel()).toBe(false);
    expect(supportsClaudeChannel({ extensions: { "claude/channel": {} } })).toBe(true);
    expect(supportsClaudeChannel({ experimental: { "claude/channel": {} } })).toBe(true);
    expect(supportsClaudeChannel({ "claude/channel": true })).toBe(true);
    expect(supportsClaudeChannel(apps)).toBe(false);
    for (const value of [false, null, [], 1, "yes", { enabled: false }, { disabled: true }]) {
      expect(supportsClaudeChannel({ extensions: { "claude/channel": value }, "claude/channel": true })).toBe(false);
    }
  });
});

describe("portable surface metadata", () => {
  it("emits standard metadata for Claude, Cursor, OpenCode and VS Code", () => {
    for (const define of [defineClaudeSurfaceMeta, defineCursorSurfaceMeta, defineOpenCodeSurfaceMeta, defineVSCodeSurfaceMeta]) {
      expect(define({ resourceUri })).toEqual({ ui: { resourceUri } });
      expect(() => define({ resourceUri: "ui://" })).toThrow(TypeError);
      expect(() => define({ resourceUri, csp: { resourceDomains: ["blob:"] } })).toThrow(TypeError);
    }
  });

  it("preserves Antigravity entrypoints, optional descriptors and bare origins", () => {
    const csp = {
      resourceDomains: ["https://static.example.org"], connectDomains: ["ws://localhost:1234", "wss://example.org"],
      frameDomains: ["http://[::1]:1234"], baseUriDomains: ["https://example.org"],
    };
    const entrypoints = ["global", "aux_pane"] as const;
    const descriptors = { label: "View", description: "Open the view", group: "Tools" };
    const meta = defineAntigravitySurfaceMeta({
      resourceUri, entrypoints, csp, ...descriptors, hideFloatingComposer: true,
    });
    expectTypeOf(meta["com.google.antigravity/ui"].entrypoints).toEqualTypeOf<AntigravitySurfaceEntrypoint[]>();
    expect(meta).toStrictEqual({
      ui: { resourceUri, csp },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "global" }, { type: "aux_pane", hideFloatingComposer: true }], ...descriptors,
      },
    });
    expect(defineAntigravitySurfaceMeta({ resourceUri })).toStrictEqual({
      ui: { resourceUri }, "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane" }] },
    });
    csp.resourceDomains[0] = "*";
    expect(meta.ui.csp?.resourceDomains).toEqual(["https://static.example.org"]);
  });

  it("keeps Antigravity titles and composer settings local to each entrypoint and UI hints on the resource", () => {
    const pane = { type: "aux_pane", title: "Inspect", hideFloatingComposer: false } as const;
    const global = { type: "global", title: "Overview" } as const;
    const meta = defineAntigravitySurfaceMeta({
      resourceUri, entrypoints: [pane, global], hideFloatingComposer: true, scrollable: false, prefersBorder: true,
    });
    expect(meta).toStrictEqual({
      ui: { resourceUri, scrollable: false, prefersBorder: true },
      "com.google.antigravity/ui": { entrypoints: [pane, global] },
    });
    expect(meta["com.google.antigravity/ui"].entrypoints[0]).not.toBe(pane);
    expect(defineAntigravitySurfaceMeta({
      resourceUri, entrypoints: ["global", "global"], hideFloatingComposer: true, scrollable: true, prefersBorder: false,
    })).toStrictEqual({
      ui: { resourceUri, scrollable: true, prefersBorder: false },
      "com.google.antigravity/ui": { entrypoints: [{ type: "global" }] },
    });
    expect(defineAntigravitySurfaceMeta({ resourceUri, entrypoints: [
      { type: "aux_pane", title: "View", hideFloatingComposer: true }, "global",
    ] })["com.google.antigravity/ui"].entrypoints).toStrictEqual([
      { type: "aux_pane", title: "View", hideFloatingComposer: true }, { type: "global" },
    ]);
  });

  it("emits matching SEP-1865 and OpenAI metadata with explicit resource-only blob support", () => {
    const connectDomains = ["wss://example.org"];
    const resourceDomains = ["blob:", "https://example.org"];
    const frameDomains = ["https://frame.example.org"];
    const meta = defineCodexSurfaceMeta({
      resourceUri, entrypoints: ["thread", "global"], widgetAccessible: true, allowBlob: true,
      csp: { resourceDomains: [...resourceDomains, "blob:"], connectDomains, frameDomains },
    });
    expectTypeOf(meta["openai/ui"].entrypoints).toEqualTypeOf<CodexSurfaceEntrypoint[]>();
    expect(meta).toEqual({
      ui: { resourceUri, csp: { resourceDomains, connectDomains, frameDomains } },
      "openai/ui": { entrypoints: [{ type: "thread" }, { type: "global" }] },
      "openai/outputTemplate": resourceUri, "openai/widgetAccessible": true,
      "openai/widgetCSP": { resource_domains: resourceDomains, connect_domains: connectDomains, frame_domains: frameDomains },
    });
    interface AppOptions extends CodexSurfaceOptions { name: string }
    const options: AppOptions = { resourceUri, name: "example" };
    const widget = (options: CodexSurfaceOptions) => defineCodexSurfaceMeta(options);
    const defaults = widget(options);
    expectTypeOf(defaults["openai/widgetAccessible"]).toEqualTypeOf<boolean>();
    expectTypeOf(defaults["openai/widgetCSP"].connect_domains).toEqualTypeOf<readonly string[]>();
    expect(defaults).toEqual({
      ui: { resourceUri }, "openai/ui": { entrypoints: [{ type: "thread" }] }, "openai/outputTemplate": resourceUri,
      "openai/widgetAccessible": false, "openai/widgetCSP": { connect_domains: [], resource_domains: [] },
    });
    for (const key of ["resourceDomains", "connectDomains", "frameDomains", "baseUriDomains"]) {
      const csp = { [key]: ["blob:"] };
      expect(() => defineAntigravitySurfaceMeta({ resourceUri, csp })).toThrow(TypeError);
      expect(() => defineCodexSurfaceMeta({ resourceUri, csp })).toThrow(TypeError);
      if (key !== "resourceDomains") {
        expect(() => defineCodexSurfaceMeta({ resourceUri, allowBlob: true, csp })).toThrow(TypeError);
      }
    }
  });

  it("preserves distinct global greetings and omits only legacy widget fields on opt-out", () => {
    const global = { type: "global", greeting: "Welcome back" } as const;
    const csp = { connectDomains: ["https://example.org"], frameDomains: ["https://frame.example.org"] };
    const options = {
      resourceUri, entrypoints: [global, "thread", global, { type: "global", greeting: "" }, "global"],
      csp, widgetAccessible: true, scrollable: true, prefersBorder: false,
    } as const;
    const pureOptions: CodexSurfaceOptions<false> = { ...options, legacyWidgetMeta: false };
    const pure = defineCodexSurfaceMeta(pureOptions);
    expect(pure).toStrictEqual({
      ui: { resourceUri, csp, scrollable: true, prefersBorder: false },
      "openai/ui": { entrypoints: [global, { type: "thread" }, { type: "global", greeting: "" }, { type: "global" }] },
    });
    expect(pure["openai/ui"].entrypoints[0]).not.toBe(global);
    expectTypeOf(pure).not.toHaveProperty("openai/outputTemplate");
    const legacy = defineCodexSurfaceMeta(options);
    expectTypeOf(legacy["openai/widgetAccessible"]).toEqualTypeOf<boolean>();
    expect(legacy).toStrictEqual(defineCodexSurfaceMeta({ ...options, legacyWidgetMeta: true }));
    expect(legacy["openai/ui"]).toStrictEqual(pure["openai/ui"]);
    expect(legacy["openai/widgetCSP"].frame_domains).toEqual(csp.frameDomains);
    const configure = (legacyWidgetMeta: boolean) => defineCodexSurfaceMeta({ ...options, legacyWidgetMeta });
    expectTypeOf(configure(true)["openai/widgetAccessible"]).toEqualTypeOf<boolean | undefined>();
    expect(configure(false)).toStrictEqual(pure);
    expect(() => defineCodexSurfaceMeta({ resourceUri, legacyWidgetMeta: false, csp: { resourceDomains: ["*"] } }))
      .toThrow(TypeError);
  });

  it("rejects invalid Codex greetings, misplaced fields and non-boolean widget flags", () => {
    for (const value of [null, false, 0, {}, []]) {
      expect(() => defineCodexSurfaceMeta({ resourceUri, legacyWidgetMeta: false, entrypoints: [
        { type: "global", greeting: fromWire(value) },
      ] })).toThrow(TypeError);
    }
    for (const value of [null, 0, "false"]) {
      expect(() => defineCodexSurfaceMeta({ resourceUri, legacyWidgetMeta: fromWire(value) })).toThrow(TypeError);
    }
    expect(() => defineCodexSurfaceMeta({ resourceUri, entrypoints: [fromWire({ type: "thread", greeting: "Hi" })] }))
      .toThrow(TypeError);
  });

  it("snapshots typed OpenAI entrypoints, including website patterns and file extensions", () => {
    const patterns = ["https://docs.example.org/doc/*", "http://*.example.com:8080/view/:id", "https://app.example.org:*"];
    const extensions = [".stl", ".tar.gz"];
    const meta = defineCodexSurfaceMeta({ resourceUri, entrypoints: [
      { type: "thread" }, { type: "global" }, { type: "deepLink", patterns }, { type: "file", extensions },
    ] });
    patterns.length = extensions.length = 0;
    expect(meta["openai/ui"]).toStrictEqual({ entrypoints: [
      { type: "thread" }, { type: "global" },
      { type: "deepLink", patterns: [
        "https://docs.example.org/doc/*", "http://*.example.com:8080/view/:id", "https://app.example.org:*",
      ] },
      { type: "file", extensions: [".stl", ".tar.gz"] },
    ] });
  });

  it("deduplicates shorthand and equivalent objects without dropping distinct options", () => {
    const meta = defineCodexSurfaceMeta({ resourceUri, entrypoints: [
      "thread", { type: "thread" }, { type: "global" }, "global", { type: "file", extensions: [".stl"] },
      { type: "file", extensions: [".step"] }, { type: "file", extensions: [".stl"] },
    ] });
    expect(meta["openai/ui"].entrypoints).toStrictEqual([
      { type: "thread" }, { type: "global" }, { type: "file", extensions: [".stl"] },
      { type: "file", extensions: [".step"] },
    ]);
  });

  it("rejects malformed UI hints and misplaced Antigravity options from untyped callers", () => {
    for (const options of [
      { scrollable: 0 }, { prefersBorder: "yes" }, { hideFloatingComposer: null }, { label: 4 },
      { description: [] }, { group: false },
      { entrypoints: [{ type: "aux_pane", title: 1 }] },
      { entrypoints: [{ type: "aux_pane", hideFloatingComposer: "false" }] },
      { entrypoints: [{ type: "global", hideFloatingComposer: false }] },
    ]) {
      expect(() => defineAntigravitySurfaceMeta({ resourceUri, ...fromWire(options) })).toThrow(TypeError);
    }
  });

  it("rejects missing or mismatched OpenAI entrypoint options", () => {
    for (const entry of [
      "deepLink", "file", { type: "deepLink" }, { type: "file" }, { type: "thread", extensions: [".stl"] },
      { type: "global", patterns: ["https://example.org/*"] }, { type: "file", extensions: [] },
      { type: "deepLink", patterns: [] }, { type: "file", extensions: ".png" }, { type: "deepLink", patterns: 42 },
    ]) {
      expect(() => defineCodexSurfaceMeta({ resourceUri, entrypoints: [fromWire(entry)] })).toThrow(TypeError);
    }
    for (const extension of ["", ".", "..", "pdf", "image/*", ".tar, .gz", ".a/b", ".a\\b", ".bad name", null, 4]) {
      expect(() => defineCodexSurfaceMeta({ resourceUri, entrypoints: [
        { type: "file", extensions: [".stl", fromWire(extension)] },
      ] })).toThrow(TypeError);
    }
    for (const pattern of [
      "", "file:///tmp/foo", "https://localhost/*", "https://intranet/*", "https://127.0.0.1/*", "http://[::1]/*",
      "https://*/*", "https://a.*.example.org/*", "https://foo*.example.org", "https://*.com/*",
      "https://bad..org/*", "https://user@example.org/*", "https://example.org:99999/*", "https://@example.org/",
      "https://example.org\\path", "https://example.org:", "https://%2a.example.org/*", "http://127.1", null, 1,
    ]) {
      expect(() => defineCodexSurfaceMeta({ resourceUri, entrypoints: [
        { type: "deepLink", patterns: [fromWire(pattern)] },
      ] })).toThrow(TypeError);
    }
  });

  it.each([
    "*", "https://*", "https://*.example.org", "data:", "javascript:alert(1)", "file:///tmp", "'self'",
    "https://example.org/", "https://example.org/a/..", "https://example.org?query", "https://example.org#fragment",
    "https://user@example.org", "https://ex..org", "https://-bad.org", "http://host:99999", "https://x\n",
    "https://example.org\\path", "https://", "blob:https://example.org",
  ])("rejects non-bare or unsafe CSP input %j without silently filtering", origin => {
    const csp = { resourceDomains: ["https://valid.example", origin] };
    expect(() => defineAntigravitySurfaceMeta({ resourceUri, csp })).toThrow(TypeError);
    expect(() => defineCodexSurfaceMeta({ resourceUri, allowBlob: true, csp })).toThrow(TypeError);
  });

  it("rejects malformed declarations and CLI registration from untyped callers", () => {
    for (const define of [defineAntigravitySurfaceMeta, defineCodexSurfaceMeta]) {
      expect(() => define({ resourceUri, entrypoints: [] })).toThrow(RangeError);
      expect(() => define({ resourceUri, entrypoints: JSON.parse('["cli"]') })).toThrow(RangeError);
      expect(() => define({ resourceUri, entrypoints: JSON.parse('[{"type":"cli"}]') })).toThrow(RangeError);
      for (const entrypoints of [null, "global", [null], [[]], [{}], [{ type: false }]]) {
        expect(() => define({ resourceUri, entrypoints: fromWire(entrypoints) })).toThrow();
      }
      for (const csp of [null, { connectDomains: "https://example.org" }, { resourceDomains: [true] }, { typo: ["*"] }]) {
        expect(() => define({ resourceUri, csp: fromWire(csp) })).toThrow(TypeError);
      }
    }
  });
});

describe("OpenAI navigation notifications", () => {
  it.each(["/", "/parts/42?tab=info&ref=a%23b", "/docs/%E6%96%87?next=https://example.org"])(
    "round-trips the app-relative URL %s without rewriting it", url => {
      const message = buildOpenAiNavigateNotification(url);
      expectTypeOf(message).toEqualTypeOf<OpenAiNavigateNotification>();
      expect(message).toStrictEqual({ jsonrpc: "2.0", method: "openai/notifications/navigate", params: { url } });
      const wire: unknown = fromWire(message);
      expect(isOpenAiNavigateNotification(wire)).toBe(true);
      if (isOpenAiNavigateNotification(wire)) expectTypeOf(wire.params.url).toEqualTypeOf<string>();
    },
  );

  it("rejects non-app URLs, fragments and invalid notification envelopes", () => {
    const message = buildOpenAiNavigateNotification("/");
    for (const url of ["", "relative", "https://example.org", "//example.org", "/\\example.org", "/a#b", "/#", "/a\nb",
      null, 4, ["/"]]) {
      expect(() => buildOpenAiNavigateNotification(fromWire(url))).toThrow(TypeError);
      expect(isOpenAiNavigateNotification({ ...message, params: { url } })).toBe(false);
    }
    for (const value of [
      null, [], {}, { ...message, id: null }, { ...message, id: 0 }, { ...message, jsonrpc: "1.0" },
      { ...message, method: "openai/notifications/deepLink" }, { ...message, params: { path: "/" } },
      { ...message, params: [] }, { ...message, params: null }, { ...message, result: {} }, { ...message, error: {} },
    ]) expect(isOpenAiNavigateNotification(value)).toBe(false);
  });
});

describe("headless Codex bridges", () => {
  it("pulls and pushes live state from one reader and releases only its own registration once", async () => {
    let state = { selection: "first" };
    const readState = vi.fn(() => state);
    const updateModelContext = vi.fn();
    const unregisterTool = vi.fn();
    const registerTool = vi.fn((_tool: WebMcpTool<typeof state>, _options: { signal: { aborted: boolean } }) => {});
    const bridge = createWebMcpBridge({
      document: { modelContext: { registerTool, unregisterTool } }, name: "read_selection",
      description: "Read selection", readState, updateModelContext,
    });
    expect(bridge.supported).toBe(true);
    expect(await bridge.ready).toBe(true);
    expect(registerTool).toHaveBeenCalledOnce();
    const [tool, { signal }] = registerTool.mock.calls[0]!;
    expect(tool).toMatchObject({
      name: "read_selection", description: "Read selection", inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
    });
    expect(readState).not.toHaveBeenCalled();
    expect(await tool.execute()).toEqual({ selection: "first" });
    state = { selection: "second" };
    await bridge.updateModelContext();
    expect(updateModelContext).toHaveBeenCalledExactlyOnceWith(state);
    expect(await tool.execute()).toBe(state);
    expect(signal.aborted).toBe(false);
    bridge.dispose();
    bridge.dispose();
    expect(signal.aborted).toBe(true);
    expect(unregisterTool).toHaveBeenCalledExactlyOnceWith("read_selection");
    await bridge.updateModelContext();
    await expect(tool.execute()).rejects.toThrow();
    expect(readState).toHaveBeenCalledTimes(3);
    expect(updateModelContext).toHaveBeenCalledOnce();
  });

  it("uses the ambient document on demand and works with signal-only disposal", async () => {
    const registerTool = vi.fn((_tool: WebMcpTool<string>, _options: { signal: { aborted: boolean } }) => Promise.resolve());
    vi.stubGlobal("document", { modelContext: { registerTool } });
    try {
      const bridge = createWebMcpBridge({ readState: () => "current", updateModelContext: vi.fn() });
      expect(await bridge.ready).toBe(true);
      const [tool, { signal }] = registerTool.mock.calls[0]!;
      expect(await tool.execute()).toBe("current");
      bridge.dispose();
      expect(signal.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stays inert without document.modelContext or after registration failure", async () => {
    const readState = vi.fn(() => "current");
    const updateModelContext = vi.fn();
    const unregisterTool = vi.fn();
    for (const document of [
      {}, { modelContext: { registerTool() { throw new Error("duplicate"); }, unregisterTool } },
      { modelContext: { registerTool: async () => { throw new Error("denied"); }, unregisterTool } },
    ]) {
      const bridge = createWebMcpBridge({ document, readState, updateModelContext });
      expect(await bridge.ready).toBe(false);
      expect(bridge.supported).toBe(false);
      await bridge.updateModelContext();
      bridge.dispose();
    }
    expect(createWebMcpBridge({ readState, updateModelContext }).supported).toBe(false);
    expect(unregisterTool).not.toHaveBeenCalled();
    expect(readState).not.toHaveBeenCalled();
    expect(updateModelContext).not.toHaveBeenCalled();
  });

  it("handles disposal during asynchronous registration and during an in-flight context read", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const unregisterTool = vi.fn();
    const updateModelContext = vi.fn();
    const readState = vi.fn(() => "state");
    const bridge = createWebMcpBridge({
      document: { modelContext: { registerTool: () => pending, unregisterTool } }, readState, updateModelContext,
    });
    const push = bridge.updateModelContext();
    bridge.dispose();
    finish();
    await push;
    expect(await bridge.ready).toBe(false);
    expect(unregisterTool).toHaveBeenCalledOnce();
    expect(readState).not.toHaveBeenCalled();

    const reading = createWebMcpBridge({
      document: { modelContext: { registerTool() {} } },
      readState: () => new Promise<string>(resolve => { finish = () => resolve("stale"); }), updateModelContext,
    });
    const inFlight = reading.updateModelContext();
    await Promise.resolve();
    reading.dispose();
    finish();
    await inFlight;
    expect(updateModelContext).not.toHaveBeenCalled();
  });

  it("discards an older read that finishes after a newer push", async () => {
    let finish!: (state: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    const readState = vi.fn<() => Promise<string>>().mockReturnValueOnce(pending).mockResolvedValue("latest");
    const updateModelContext = vi.fn();
    const bridge = createWebMcpBridge({
      document: { modelContext: { registerTool() {} } }, readState, updateModelContext,
    });
    const earlier = bridge.updateModelContext();
    await bridge.updateModelContext();
    finish("earlier");
    await earlier;
    expect(updateModelContext).toHaveBeenCalledExactlyOnceWith("latest");
    bridge.dispose();
  });

  it("orders deliveries and reports a rejected push without blocking the next one", async () => {
    let started!: () => void;
    const delivering = new Promise<void>(resolve => { started = resolve; });
    let fail!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => { fail = reject; });
    const delivered: number[] = [];
    let selection = 0;
    const bridge = createWebMcpBridge({
      document: { modelContext: { registerTool() {} } }, readState: () => ++selection,
      async updateModelContext(state) {
        delivered.push(state);
        if (state === 1) {
          started();
          await pending;
        }
      },
    });
    const first = bridge.updateModelContext();
    await delivering;
    const next = bridge.updateModelContext();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(delivered).toEqual([1]);
    fail(new Error("delivery failed"));
    await expect(first).rejects.toThrow("delivery failed");
    await next;
    expect(delivered).toEqual([1, 2]);
    bridge.dispose();
  });

  it("adapts the optional window API with its receiver intact and only opens HTTP(S) URLs", async () => {
    const openai = {
      callTool: vi.fn(async function (this: unknown, name: string, args: unknown) {
        expect(this).toBe(openai);
        return { name, args };
      }),
      sendFollowUpMessage: vi.fn(), openExternal: vi.fn(),
    };
    const bridge = createOpenAiWindowBridge({ openai });
    expect(bridge.supported).toBe(true);
    expect(await bridge.callTool("view", { id: 1 })).toEqual({ name: "view", args: { id: 1 } });
    bridge.sendMessage("Hello");
    expect(openai.sendFollowUpMessage).toHaveBeenCalledExactlyOnceWith({ prompt: "Hello" });
    bridge.openLink("https://example.org");
    expect(() => bridge.openLink("javascript:alert(1)")).toThrow(TypeError);
    expect(openai.openExternal).toHaveBeenCalledExactlyOnceWith({ href: "https://example.org/" });
    expect(createOpenAiWindowBridge({}).supported).toBe(false);
    expect(createOpenAiWindowBridge().callTool("view")).toBeUndefined();
  });
});
