import {
  diagnosePluginBundle, record, safeArgument, safeCommand, safePath, safeServerName, semver, targets, validEnvironment,
} from "./doctor.js";
import type {
  CompiledPluginBundle, PluginCompileOptions, PluginHooks, PluginTarget, PortableMcpServer, PortablePluginManifest,
  StandaloneMcpConfig,
} from "./types.js";

type Manifest = PortablePluginManifest<PluginHooks>;

// Snapshot plain data in key order. Getters and toJSON must not rewrite validated fields during emission.
function snapshot<T>(input: T, ancestors = new Set<object>()): T {
  if (input === null || typeof input !== "object") {
    if (typeof input === "function") throw new TypeError("Expected plugin data");
    return input;
  }
  const array = Array.isArray(input);
  if ((!array && !record(input)) || ancestors.has(input)) throw new TypeError("Expected plain plugin data");
  ancestors.add(input);
  const keys = Object.keys(input);
  if (array && keys.length !== input.length) throw new TypeError("Expected a dense array");
  const entries = (array ? keys : keys.sort()).map((key, index) => {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field || !("value" in field) || (array && key !== String(index))) throw new TypeError("Expected plugin data");
    return [key, snapshot(field.value, ancestors)] as const;
  });
  ancestors.delete(input);
  return (array ? entries.map(([, value]) => value) : Object.fromEntries(entries)) as T;
}

function slug(value: string) {
  return typeof value === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value);
}

function validateServer(name: string, server: PortableMcpServer) {
  if (!safeServerName(name) || !record(server)) throw new TypeError("Invalid MCP server name or configuration");
  const { type, command, args, env, url } = server;
  if (url !== undefined) {
    if (command !== undefined || args !== undefined || env !== undefined ||
        (type !== undefined && !["http", "sse", "streamable-http", "remote"].includes(type)) ||
        typeof url !== "string" || !/^https?:\/\/[^/?#]/i.test(url) || /[\s\\\u0000-\u001f\u007f]/.test(url) ||
        !URL.canParse(url)) throw new TypeError("Invalid remote MCP server");
  } else if ((type !== undefined && type !== "stdio") || !safeCommand(command) ||
      (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== "string"))) ||
      (env !== undefined && !validEnvironment(env))) {
    throw new TypeError("Invalid stdio MCP server");
  }
}

function validateServers(servers: Manifest["mcpServers"]) {
  if (!record(servers) || !Object.keys(servers).length) throw new TypeError("Expected a non-empty mcpServers map");
  for (const [name, server] of Object.entries(servers)) validateServer(name, server);
}

function compileServer(
  { type, command, args, env, url }: PortableMcpServer, target: StandaloneMcpConfig["target"],
) {
  if (target === "opencode") {
    return command === undefined ? { type: "remote", url, enabled: true } : {
      type: "local", command: [command, ...(args ?? [])], enabled: true, environment: env,
    };
  }
  if (target === "vscode") {
    return url === undefined ? { type: "stdio", command, args, env } : { type: type === "sse" ? "sse" : "http", url };
  }
  if (url !== undefined) return { type, url };
  // Codex 0.178 rejects the stdio transport discriminator in .mcp.json.
  return { type: target === "codex" ? undefined : type, command, args, env };
}

function prettyJson(data: unknown) {
  return JSON.stringify(data, null, 2) + "\n";
}

function tomlString(value: string) {
  // TOML escapes must represent Unicode scalar values. JSON also leaves DEL unescaped.
  if (/[\ud800-\udfff]/u.test(value)) throw new TypeError("Invalid Unicode in TOML string");
  return JSON.stringify(value).replace(/[\u007f-\u009f]/g, c => "\\u00" + c.charCodeAt(0).toString(16));
}

function tomlKey(key: string) {
  return /^[\w-]+$/.test(key) ? key : tomlString(key);
}

function codexToml(name: string, { command, args, env, url }: PortableMcpServer) {
  const table = "mcp_servers." + tomlKey(name);
  const lines = ["[" + table + "]"];
  if (url !== undefined) {
    lines.push("url = " + tomlString(url));
  } else {
    lines.push("command = " + tomlString(command));
    if (args) lines.push("args = [" + args.map(tomlString).join(", ") + "]");
    if (env) {
      lines.push("", "[" + table + ".env]");
      for (const [key, value] of Object.entries(env)) lines.push(tomlKey(key) + " = " + tomlString(value));
    }
  }
  return lines.join("\n") + "\n";
}

export function formatStandaloneMcpConfig(
  serverName: string, server: PortableMcpServer, target: StandaloneMcpConfig["target"],
): StandaloneMcpConfig {
  if (target !== "generic" && target !== "vscode" && !targets.includes(target)) {
    throw new TypeError("Unsupported plugin target");
  }
  const data = snapshot(server);
  validateServer(serverName, data);
  // Bundle compilation checks argument paths in the plugin doctor.
  if (data.args && !data.args.every(safeArgument)) throw new TypeError("Unsafe MCP server argument");
  if (target === "codex") return { target, format: "toml", content: codexToml(serverName, data) };
  const servers = { [serverName]: compileServer(data, target) };
  const root = target === "opencode" ? "mcp" : target === "vscode" ? "servers" : "mcpServers";
  return { target, format: "json", content: prettyJson({ [root]: servers }) };
}

function relative(path: string): string {
  return path.startsWith("./") ? path : "./" + path;
}

function marketplaceEntry(name: string, marketplace: NonNullable<PluginCompileOptions["marketplace"]>) {
  const { name: market, displayName, sourcePath = "./", category } = marketplace;
  if (!slug(market) || (sourcePath !== "./" && !safePath(sourcePath, true))) {
    throw new TypeError("Invalid marketplace name or source path");
  }
  return {
    name: market,
    interface: displayName === undefined ? undefined : { displayName },
    plugins: [{
      name, source: { source: "local", path: relative(sourcePath) },
      policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" },
      category: category ?? "Productivity",
    }],
  };
}

function prepare(input: Manifest, options: PluginCompileOptions) {
  const manifest = snapshot(input);
  const { marketplace, ...checks } = snapshot(options);
  const { name, version, description } = manifest;
  if (!slug(name)) throw new TypeError("Expected a lowercase plugin name in kebab-case");
  if (!semver(version)) throw new TypeError("Expected a strict SemVer plugin version");
  if (typeof description !== "string" || !description.trim()) throw new TypeError("Expected a plugin description");
  validateServers(manifest.mcpServers);
  const diagnostics = diagnosePluginBundle({ ...checks, manifest });
  const unsafe = diagnostics.find(issue => issue.code === "unsafe-path");
  if (unsafe) throw new TypeError("Unsafe plugin path in " + unsafe.path);
  return { manifest, diagnostics, marketplace };
}

function render({ manifest, diagnostics, marketplace }: ReturnType<typeof prepare>, target: PluginTarget): CompiledPluginBundle {
  if (!targets.includes(target)) throw new TypeError("Unsupported plugin target");
  const { name, version, description, author, homepage, repository, license, keywords, displayName,
    suggestedPrompts, logo, skillsDir, commandsDir, rulesDir, hooks, interface: ui, mcpServers,
    surfaces: _surfaces, ...extra } = manifest;
  const files: Record<string, string> = {};
  function emit(path: string, data: unknown) {
    if (!safePath(path)) throw new TypeError("Unsafe virtual file path");
    files[path] = prettyJson(data);
  }
  const servers = Object.fromEntries(Object.entries(mcpServers)
    .map(([key, server]) => [key, compileServer(server, target)]));
  const common = { name, version, description, author, homepage, repository, license, keywords };
  const skills = skillsDir && relative(skillsDir);
  const icon = logo && relative(logo);
  const hookPath = typeof hooks === "string" ? relative(hooks) : undefined;
  switch (target) {
    case "antigravity":
      emit("plugin.json", { ...common, displayName, logo: icon, suggestedPrompts, skills: skills && [skills] });
      emit("mcp_config.json", { mcpServers: servers });
      break;
    case "codex":
      emit(".codex-plugin/plugin.json", {
        ...common, skills: skills ?? "./skills/", mcpServers: "./.mcp.json", hooks: hookPath,
        interface: ui && {
          ...ui, logo: ui.logo && relative(ui.logo), composerIcon: ui.composerIcon && relative(ui.composerIcon),
          screenshots: ui.screenshots?.map(relative),
        },
      });
      emit(".mcp.json", { mcpServers: servers });
      if (marketplace !== undefined) {
        emit(".agents/plugins/marketplace.json", marketplaceEntry(name, marketplace));
      }
      break;
    case "claude": {
      const unknown = Object.keys(extra)[0];
      if (unknown !== undefined) throw new TypeError(`Unknown Claude plugin manifest field "${unknown}"`);
      emit(".claude-plugin/plugin.json", {
        ...common, mcpServers: "./.mcp.json", skills, commands: commandsDir && relative(commandsDir),
        hooks: hookPath ?? hooks,
      });
      emit(".mcp.json", { mcpServers: servers });
      break;
    }
    case "cursor":
      emit(".cursor-plugin/plugin.json", {
        ...common, displayName, logo: icon, skills, rules: rulesDir && relative(rulesDir),
        hooks: hookPath, mcpServers: "./mcp.json",
      });
      emit("mcp.json", { mcpServers: servers });
      break;
    case "opencode":
      emit("opencode.json", { $schema: "https://opencode.ai/config.json", mcp: servers });
      break;
  }
  return Object.freeze({ target, files: Object.freeze(files), diagnostics });
}

export function compilePluginBundle(
  manifest: Manifest, target: PluginTarget, options: PluginCompileOptions = {},
): CompiledPluginBundle {
  return render(prepare(manifest, options), target);
}

export function compileAllPluginBundles(
  manifest: Manifest, selected: readonly PluginTarget[] = targets, options: PluginCompileOptions = {},
): readonly CompiledPluginBundle[] {
  const source = prepare(manifest, options);
  return selected.map(target => render(source, target));
}
