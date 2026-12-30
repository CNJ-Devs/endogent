import type {
  PluginDiagnostic, PluginDoctorOptions, PluginHooks, PluginLinkExpectation, PluginLinkResult, PluginTarget,
} from "./types.js";

export const targets: readonly PluginTarget[] = ["antigravity", "codex", "claude", "cursor", "opencode"];

const controls = /[\u0000-\u001f\u007f-\u009f]/;
const rootVariable = /\$\{(?:(?:CLAUDE|CODEX|CURSOR|ANTIGRAVITY)_)?PLUGIN_ROOT\}/;
const traversal = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

export function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

export function safeServerName(name: string): boolean {
  return typeof name === "string" && /^[a-z0-9][\w-]*(?:\.[\w-]+)*$/i.test(name) &&
    !/^(?:__proto__|prototype|constructor)$/i.test(name);
}

export function validEnvironment(env: unknown): env is Record<string, string> {
  return record(env) && Object.entries(env).every(([key, value]) =>
    key && !controls.test(key) && !key.includes("=") && !["__proto__", "constructor", "prototype"].includes(key) &&
    typeof value === "string" && !value.includes("\0"));
}

export function safePath(path: unknown, directory = false): path is string {
  if (typeof path !== "string" || !path.trim() || /[\\:]/.test(path) || controls.test(path)) return false;
  const relative = path.replace(/^\.\//, "");
  const parts = (directory ? relative.replace(/\/$/, "") : relative).split("/");
  return parts.every(part => !["", ".", ".."].includes(part.trim()));
}

export function safeCommand(command: unknown): command is string {
  return typeof command === "string" && !!command.trim() && !controls.test(command) && !traversal.test(command);
}

export function safeArgument(value: unknown): value is string {
  // A bare filename can be a path even without a slash or a drive prefix.
  return typeof value === "string" && !controls.test(value) && !traversal.test(value.replace(/^--?[\w-]+=/, ""));
}

export function semver(value: string) {
  if (typeof value !== "string") return;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.exec(value);
  if (!match) return;
  const pre = match[4]?.split(".");
  if (pre?.some(id => /^0\d+$/.test(id))) return;
  return { core: match.slice(1, 4), pre };
}

// Compare digit strings without rounding identifiers beyond Number.MAX_SAFE_INTEGER.
function compareIds(a: readonly string[], b: readonly string[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const left = a[i]!, right = b[i]!;
    if (left === right) continue;
    const numeric = /^\d+$/.test(left);
    if (numeric !== /^\d+$/.test(right)) return numeric ? -1 : 1;
    if (numeric && left.length !== right.length) return left.length - right.length;
    return left < right ? -1 : 1;
  }
  return a.length - b.length;
}

function newer(version: string, previous: string): boolean {
  const a = semver(version), b = semver(previous);
  if (!a || !b) return false;
  const core = compareIds(a.core, b.core);
  if (core) return core > 0;
  if (!a.pre || !b.pre) return !a.pre && !!b.pre;
  return compareIds(a.pre, b.pre) > 0;
}

function matchesBuild(html: string, build: string): boolean {
  if (!build || /[\s"'&<>]/.test(build)) return false;
  // Only the opening root tag after the prolog can supply the marker.
  const prolog = /\s*(?:<!--.*?-->|<!doctype\s+html\s*>)/isy;
  let offset = 0;
  while (prolog.test(html)) offset = prolog.lastIndex;
  const root = /\s*<html(?=[\s>])/iy;
  root.lastIndex = offset;
  if (!root.test(html)) return false;
  offset = root.lastIndex;
  const attribute = /\s+([^\s"'<>=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/y;
  let found = false;
  for (;;) {
    attribute.lastIndex = offset;
    const match = attribute.exec(html);
    if (!match) break;
    offset = attribute.lastIndex;
    if (match[1]!.toLowerCase() !== "data-build") continue;
    if (found || (match[2] ?? match[3] ?? match[4]) !== build) return false;
    found = true;
  }
  return found && /^\s*>/.test(html.slice(offset));
}

function surfaceUri(uri: string) {
  if (typeof uri !== "string" || !uri.startsWith("ui://") || /[\s\\]|%(?![\da-f]{2})/i.test(uri) || controls.test(uri)) return false;
  try {
    const url = new URL(uri);
    return !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

function parseObject(json: string) {
  try {
    const value: unknown = JSON.parse(json);
    return record(value) ? value : undefined;
  } catch {
    return;
  }
}

function launcher(server: Record<string, unknown>, openCode: boolean) {
  if (openCode) {
    const argv = Array.isArray(server.command) ? server.command : [];
    return { command: argv[0], args: argv.slice(1), env: server.environment };
  }
  const { command, args = [], env } = server;
  return { command, args, env };
}

export function diagnosePluginBundle({
  manifest, compiledFiles, previousVersion, htmlSnapshots, requireAbsoluteCommand,
}: PluginDoctorOptions<PluginHooks>): readonly PluginDiagnostic[] {
  const issues: PluginDiagnostic[] = [];
  function report(code: PluginDiagnostic["code"], path: string, message: string, severity: PluginDiagnostic["severity"] = "error") {
    issues.push(Object.freeze({ code, severity, path, message }));
  }
  function checkPath(value: unknown, path: string, directory = false) {
    if (value !== undefined && !safePath(value, directory)) {
      report("unsafe-path", path, "Expected a relative path inside the plugin bundle");
    }
  }
  function assets(data: Record<string, unknown>, file?: string) {
    const prefix = file ? file + "#" : "";
    for (const key of ["skillsDir", "rulesDir", "commandsDir", "skills", "rules", "commands"]) {
      const value = data[key];
      if (Array.isArray(value)) value.forEach((item, i) => checkPath(item, prefix + key + "[" + i + "]", true));
      else checkPath(value, prefix + key, true);
    }
    checkPath(data.logo, prefix + "logo");
    const inlineHooks = !file || /(?:^|\/)\.claude-plugin\/plugin\.json$/.test(file);
    if (!inlineHooks || !record(data.hooks)) checkPath(data.hooks, prefix + "hooks");
    if (typeof data.mcpServers === "string") checkPath(data.mcpServers, prefix + "mcpServers");
    if (record(data.interface)) {
      for (const key of ["logo", "composerIcon"]) checkPath(data.interface[key], prefix + "interface." + key);
      const screenshots = data.interface.screenshots;
      if (Array.isArray(screenshots)) {
        screenshots.forEach((item, i) => checkPath(item, prefix + "interface.screenshots[" + i + "]"));
      }
    }
  }
  function literal(value: string, path: string) {
    if (rootVariable.test(value)) report("literal-plugin-root", path, "Resolve the plugin root before installation");
  }
  function executable(command: unknown, path: string) {
    if (!safeCommand(command)) {
      report("unsafe-path", path, "Invalid executable path");
    } else if (!/^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)/i.test(command)) {
      report("relative-command", path, "Use an absolute executable path for portability",
        requireAbsoluteCommand ? "error" : "warning");
    }
  }
  function argument(value: unknown, path: string) {
    if (!safeArgument(value)) report("unsafe-path", path, "Unsafe command argument path");
  }

  assets({ ...manifest });
  if (!semver(manifest.version) || (previousVersion !== undefined && !newer(manifest.version, previousVersion))) {
    report("stale-version", "version", "Expected strict SemVer and an increase over the previous version");
  }
  for (const [name, server] of Object.entries(manifest.mcpServers)) {
    const path = "mcpServers." + name;
    if (server.command === undefined) {
      literal(server.url, path + ".url");
      continue;
    }
    executable(server.command, path + ".command");
    literal(server.command, path + ".command");
    server.args?.forEach((arg, i) => {
      const field = path + ".args[" + i + "]";
      argument(arg, field);
      literal(arg, field);
    });
    for (const [key, value] of Object.entries(server.env ?? {})) literal(value, path + ".env." + key);
  }
  manifest.surfaces?.forEach((surface, i) => {
    if (!surfaceUri(typeof surface === "string" ? surface : surface.uri)) {
      report("invalid-surface-uri", "surfaces[" + i + "]", "Expected a ui:// resource with a host");
    }
  });
  for (const { uri, html, expectedBuild } of htmlSnapshots ?? []) {
    if (!matchesBuild(html, expectedBuild ?? manifest.version)) {
      report("data-build-mismatch", uri, "Expected a single matching data-build on the HTML root");
    }
  }
  for (const [path, text] of Object.entries(compiledFiles ?? {})) {
    checkPath(path, path);
    const file = path.split("/").at(-1);
    if (file === "plugin.json" || file === "marketplace.json") {
      const data = parseObject(text);
      if (!data) continue;
      if (file === "plugin.json") assets(data, path);
      else if (Array.isArray(data.plugins)) {
        data.plugins.forEach((entry, i) => {
          if (!record(entry)) return;
          const source = record(entry.source) ? entry.source.path : entry.source;
          if (source !== "./") checkPath(source, path + "#plugins[" + i + "].source", true);
        });
      }
    } else if (file === ".mcp.json" || file === "mcp.json" || file === "mcp_config.json" || file === "opencode.json") {
      const data = parseObject(text);
      literal(data && text.includes("\\u") && !rootVariable.test(text) ? JSON.stringify(data) : text, path);
      const openCode = file === "opencode.json";
      const servers = openCode ? data?.mcp : data?.mcpServers;
      if (!record(servers)) continue;
      for (const [name, server] of Object.entries(servers)) {
        if (!record(server) || server.command === undefined) continue;
        const field = path + (openCode ? "#mcp." : "#mcpServers.") + name;
        const source = manifest.mcpServers[name];
        const { command, args } = launcher(server, openCode);
        if (command !== source?.command) executable(command, field + (openCode ? ".command[0]" : ".command"));
        if (Array.isArray(args)) args.forEach((arg, i) => {
          if (arg !== source?.args?.[i]) {
            argument(arg, field + (openCode ? ".command[" + (i + 1) : ".args[" + i) + "]");
          }
        });
      }
    }
  }
  return Object.freeze(issues);
}

export function verifyPluginLink({
  target, configJson, serverName, expectedCommand, expectedArgs, requiredEnv,
}: PluginLinkExpectation): PluginLinkResult {
  const fail = (reason: string) => ({ linked: false, reasons: [reason] });
  if (!targets.includes(target)) return fail("Unsupported plugin target");
  const config = parseObject(configJson);
  if (!config) return fail("Invalid MCP configuration JSON");
  const openCode = target === "opencode";
  const servers = openCode ? config.mcp : config.mcpServers;
  if (!safeServerName(serverName) || !record(servers) || !Object.hasOwn(servers, serverName)) {
    return fail("MCP server not found");
  }
  const server = servers[serverName];
  if (!record(server) || server.url !== undefined ||
      (openCode ? server.type !== "local" : server.type !== undefined && server.type !== "stdio")) {
    return fail("Expected a local stdio server");
  }
  if (target === "codex" && server.type !== undefined) return fail("Unexpected Codex stdio type");
  if ((server.enabled !== undefined && server.enabled !== true) ||
      (server.disabled !== undefined && server.disabled !== false)) return fail("MCP server is not enabled");
  const { command, args, env } = launcher(server, openCode);
  const reasons: string[] = [];
  if (!safeCommand(command)) reasons.push("Invalid command");
  else if (command !== expectedCommand) reasons.push("Command mismatch");
  if (!Array.isArray(args) || !args.every(safeArgument)) {
    reasons.push("Invalid command arguments");
  } else if (expectedArgs && (args.length !== expectedArgs.length || expectedArgs.some((arg, i) => arg !== args[i]))) {
    reasons.push("Arguments mismatch");
  }
  if (env !== undefined && !validEnvironment(env)) {
    reasons.push("Invalid environment");
  } else if (requiredEnv) {
    const entries = Array.isArray(requiredEnv) ? requiredEnv.map(key => [key, undefined]) : Object.entries(requiredEnv);
    for (const [name, expected] of entries) {
      if (!record(env) || !Object.hasOwn(env, name)) reasons.push("Missing environment variable " + name);
      else if (expected !== undefined && env[name] !== expected) reasons.push("Environment mismatch for " + name);
    }
  }
  return { linked: reasons.length === 0, reasons };
}
