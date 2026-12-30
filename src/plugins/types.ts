export type PluginTarget = "antigravity" | "codex" | "claude" | "cursor" | "opencode";

export interface StandaloneMcpConfig {
  readonly target: PluginTarget | "generic" | "vscode";
  readonly format: "json" | "toml";
  readonly content: string;
}

export type PortableMcpServer = {
  readonly type?: "stdio";
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly url?: never;
} | {
  readonly type?: "http" | "sse" | "streamable-http" | "remote";
  readonly url: string;
  readonly command?: never;
  readonly args?: never;
  readonly env?: never;
};

export type PluginHooks = string | Readonly<Record<string, unknown>>;

export interface PortablePluginManifest<Hooks extends PluginHooks = string> {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly displayName?: string;
  readonly author?: string | { readonly name: string; readonly email?: string; readonly url?: string };
  readonly homepage?: string;
  readonly repository?: string;
  readonly license?: string;
  readonly keywords?: readonly string[];
  readonly suggestedPrompts?: readonly string[];
  readonly logo?: string;
  readonly skillsDir?: string;
  readonly commandsDir?: string;
  readonly rulesDir?: string;
  /** Paths are portable across hook-aware targets. Inline definitions are specific to Claude. */
  readonly hooks?: Hooks;
  readonly interface?: {
    readonly displayName?: string;
    readonly shortDescription?: string;
    readonly longDescription?: string;
    readonly developerName?: string;
    readonly category?: string;
    readonly capabilities?: readonly string[];
    readonly websiteURL?: string;
    readonly privacyPolicyURL?: string;
    readonly termsOfServiceURL?: string;
    readonly defaultPrompt?: string | readonly string[];
    readonly brandColor?: string;
    readonly composerIcon?: string;
    readonly logo?: string;
    readonly screenshots?: readonly string[];
  };
  readonly mcpServers: Readonly<Record<string, PortableMcpServer>>;
  readonly surfaces?: readonly (string | { readonly uri: string; readonly name?: string })[];
}

export interface PluginDiagnostic {
  readonly code: "literal-plugin-root" | "stale-version" | "data-build-mismatch" |
    "invalid-surface-uri" | "relative-command" | "unsafe-path";
  readonly severity: "warning" | "error";
  readonly path: string;
  readonly message: string;
}

export interface CompiledPluginBundle {
  readonly target: PluginTarget;
  readonly files: Readonly<Record<string, string>>;
  readonly diagnostics: readonly PluginDiagnostic[];
}

export interface PluginDoctorOptions<Hooks extends PluginHooks = string> {
  readonly manifest: PortablePluginManifest<Hooks>;
  readonly compiledFiles?: Readonly<Record<string, string>>;
  readonly previousVersion?: string;
  readonly htmlSnapshots?: readonly { readonly uri: string; readonly html: string; readonly expectedBuild?: string }[];
  readonly requireAbsoluteCommand?: boolean;
}

export interface PluginCompileOptions extends Omit<PluginDoctorOptions, "manifest" | "compiledFiles"> {
  readonly marketplace?: {
    readonly name: string;
    readonly displayName?: string;
    /** Relative to the marketplace root. Defaults to the bundle root. */
    readonly sourcePath?: string;
    readonly category?: string;
  };
}

export interface PluginLinkExpectation {
  readonly target: PluginTarget;
  readonly configJson: string;
  readonly serverName: string;
  readonly expectedCommand: string;
  /** Omit to allow any arguments. An empty array requires none. */
  readonly expectedArgs?: readonly string[];
  /** A list checks presence. A map also checks exact values. */
  readonly requiredEnv?: readonly string[] | Readonly<Record<string, string>>;
}

export interface PluginLinkResult {
  readonly linked: boolean;
  readonly reasons: readonly string[];
}
