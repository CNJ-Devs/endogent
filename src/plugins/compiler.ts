import {
  diagnosePluginBundle, record, safeCommand, safePath, safeServerName, semver, targets, validEnvironment,
} from "./doctor.js";
import type {
  CompiledPluginBundle, PluginCompileOptions, PluginTarget, PortableMcpServer, PortablePluginManifest,
} from "./types.js";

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

function validateServers(servers: PortablePluginManifest["mcpServers"]) {
  if (!record(servers) || !Object.keys(servers).length) throw new TypeError("Expected a non-empty mcpServers map");
  for (const [name, server] of Object.entries(servers)) {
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
}

function compileServer({ type, command, args, env, url }: PortableMcpServer, target: PluginTarget) {
  if (target === "opencode") {
    return command === undefined ? { type: "remote", url, enabled: true } : {
      type: "local", command: [command, ...(args ?? [])], enabled: true, environment: env,
    };
  }
  if (url !== undefined) return { type, url };
  // Codex 0.178 rejects the stdio transport discriminator in .mcp.json.
  return { type: target === "codex" ? undefined : type, command, args, env };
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

function prepare(input: PortablePluginManifest, options: PluginCompileOptions) {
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
    suggestedPrompts, logo, skillsDir, commandsDir, rulesDir, hooks, interface: ui } = manifest;
  const files: Record<string, string> = {};
  function emit(path: string, data: unknown) {
    if (!safePath(path)) throw new TypeError("Unsafe virtual file path");
    files[path] = JSON.stringify(data, null, 2) + "\n";
  }
  const servers = Object.fromEntries(Object.entries(manifest.mcpServers)
    .map(([key, server]) => [key, compileServer(server, target)]));
  const common = { name, version, description, author, homepage, repository, license, keywords };
  const skills = skillsDir && relative(skillsDir);
  const icon = logo && relative(logo);
  const hookPath = hooks && relative(hooks);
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
    case "claude":
      emit(".claude-plugin/plugin.json", {
        ...common, mcpServers: "./.mcp.json", skills, commands: commandsDir && relative(commandsDir),
      });
      emit(".mcp.json", { mcpServers: servers });
      break;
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
  manifest: PortablePluginManifest, target: PluginTarget, options: PluginCompileOptions = {},
): CompiledPluginBundle {
  return render(prepare(manifest, options), target);
}

export function compileAllPluginBundles(
  manifest: PortablePluginManifest, selected: readonly PluginTarget[] = targets, options: PluginCompileOptions = {},
): readonly CompiledPluginBundle[] {
  const source = prepare(manifest, options);
  return selected.map(target => render(source, target));
}
