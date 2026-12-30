import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  compileAllPluginBundles, compilePluginBundle, diagnosePluginBundle, formatStandaloneMcpConfig, verifyPluginLink,
  type CompiledPluginBundle, type PluginLinkExpectation, type PluginTarget, type PortableMcpServer,
  type PortablePluginManifest,
} from "../src/plugins/index.js";
import { snapshotAppHtml } from "../src/surface/index.js";

const common = {
  name: "sample-tools", version: "1.0.0", description: "Sample tools",
  author: { name: "Example", email: "tools@example.org" }, homepage: "https://example.org",
  repository: "https://example.org/repo", license: "MIT", keywords: ["tools", "sample"],
};
const stdio = {
  type: "stdio", command: "/opt/example/bin/node", args: ["./server.js", "--stdio"],
  env: { MODE: "test", LANGUAGE: "en" },
} as const;
const remote = { type: "http", url: "https://example.org/mcp" } as const;
const uri = "ui://example/app.html";
const manifest = {
  ...common, displayName: "Sample Tools", suggestedPrompts: ["Open a view"], logo: "assets/logo.svg",
  skillsDir: "./skills/", commandsDir: "commands", rulesDir: "./rules", hooks: "hooks/hooks.json",
  interface: { displayName: "Example tools", composerIcon: "./assets/icon.png", screenshots: ["assets/app.png"] },
  mcpServers: { sample: stdio, docs: remote }, surfaces: [{ uri }],
} as const satisfies PortablePluginManifest;
const paths = {
  antigravity: "mcp_config.json", codex: ".mcp.json", claude: ".mcp.json", cursor: "mcp.json", opencode: "opencode.json",
} as const;
const targets = Object.keys(paths) as PluginTarget[];

function contents(bundle: CompiledPluginBundle) {
  return Object.fromEntries(Object.entries(bundle.files).map(([path, json]) => [path, JSON.parse(json)]));
}

describe("portable plugin compiler", () => {
  it("emits Antigravity root files with array-valued skills and no cross-host fields", () => {
    expect(contents(compilePluginBundle(manifest, "antigravity"))).toEqual({
      "plugin.json": {
        ...common, displayName: manifest.displayName, logo: "./assets/logo.svg",
        suggestedPrompts: manifest.suggestedPrompts, skills: ["./skills/"],
      },
      "mcp_config.json": { mcpServers: manifest.mcpServers },
    });
  });

  it("omits only the Codex stdio type and optionally emits a local marketplace entry", () => {
    const { command, args, env } = stdio;
    const expected = {
      ".codex-plugin/plugin.json": {
        ...common, skills: "./skills/", mcpServers: "./.mcp.json", hooks: "./hooks/hooks.json",
        interface: { ...manifest.interface, screenshots: ["./assets/app.png"] },
      },
      ".mcp.json": { mcpServers: { sample: { command, args, env }, docs: remote } },
    };
    expect(contents(compilePluginBundle(manifest, "codex"))).toEqual(expected);
    const marketplace = { name: "team", displayName: "Team Tools", sourcePath: "plugins/sample-tools", category: "Tools" };
    expect(contents(compilePluginBundle(manifest, "codex", { marketplace }))).toEqual({
      ...expected,
      ".agents/plugins/marketplace.json": {
        name: "team", interface: { displayName: "Team Tools" },
        plugins: [{
          name: "sample-tools", source: { source: "local", path: "./plugins/sample-tools" },
          policy: { installation: "AVAILABLE", authentication: "ON_INSTALL" }, category: "Tools",
        }],
      },
    });
    const all = compileAllPluginBundles(manifest, undefined, { marketplace: { name: "team" } });
    const catalogs = all.filter(bundle => ".agents/plugins/marketplace.json" in bundle.files);
    expect(catalogs.map(bundle => bundle.target)).toEqual(["codex"]);
    expect(contents(catalogs[0]!)[".agents/plugins/marketplace.json"].plugins[0].source.path).toBe("./");
  });

  it("keeps Claude commands and Cursor rules, hooks and MCP file references distinct", () => {
    const source: PortablePluginManifest = manifest;
    expectTypeOf(source.hooks).toEqualTypeOf<string | undefined>();
    expect(contents(compilePluginBundle(manifest, "claude"))).toEqual({
      ".claude-plugin/plugin.json": {
        ...common, mcpServers: "./.mcp.json", skills: "./skills/", commands: "./commands", hooks: "./hooks/hooks.json",
      },
      ".mcp.json": { mcpServers: manifest.mcpServers },
    });
    expect(contents(compilePluginBundle(manifest, "cursor"))).toEqual({
      ".cursor-plugin/plugin.json": {
        ...common, displayName: manifest.displayName, logo: "./assets/logo.svg", skills: "./skills/",
        rules: "./rules", hooks: "./hooks/hooks.json", mcpServers: "./mcp.json",
      },
      "mcp.json": { mcpServers: manifest.mcpServers },
    });
  });

  it("round-trips inline hooks only in Claude bundles and keeps path checks on other hosts", () => {
    const hooks = { SessionStart: [{ hooks: [{ type: "command", command: "echo ready" }] }] };
    const input: PortablePluginManifest<typeof hooks> = { ...manifest, hooks };
    for (const bundle of compileAllPluginBundles(input)) {
      expect(bundle.diagnostics).toEqual([]);
      expect(diagnosePluginBundle({ manifest: input, compiledFiles: bundle.files })).toEqual([]);
      const files = contents(bundle);
      if (bundle.target === "claude") {
        expect(files[".claude-plugin/plugin.json"]).toStrictEqual({
          ...common, mcpServers: "./.mcp.json", skills: "./skills/", commands: "./commands", hooks,
        });
      } else {
        for (const value of Object.values(files)) expect(value).not.toHaveProperty("hooks");
      }
    }
    for (const path of [".cursor-plugin/plugin.json", ".codex-plugin/plugin.json"]) {
      const compiledFiles = { [path]: JSON.stringify({ hooks }) };
      expect(diagnosePluginBundle({ manifest, compiledFiles }))
        .toMatchObject([{ code: "unsafe-path", path: path + "#hooks" }]);
    }
  });

  it("keeps Claude plugin roots strict and accepts only safe hook paths or inline objects", () => {
    const path = ".claude-plugin/plugin.json";
    const { hooks, ...withoutHooks } = manifest;
    expect(contents(compilePluginBundle(withoutHooks, "claude"))[path]).not.toHaveProperty("hooks");
    expect(contents(compilePluginBundle({ ...manifest, hooks: "./" + hooks }, "claude"))[path].hooks).toBe("./" + hooks);
    for (const extra of [{ agents: "./agents/" }, { unexpected: true }]) {
      expect(() => compilePluginBundle({ ...manifest, ...extra }, "claude")).toThrow(TypeError);
    }
    for (const hooks of ["../out", "/hooks.json", null, [], true, 1]) {
      const invalid = JSON.parse(JSON.stringify({ ...manifest, hooks }));
      expect(() => compilePluginBundle(invalid, "claude")).toThrow(TypeError);
      expect(diagnosePluginBundle({ manifest, compiledFiles: { [path]: JSON.stringify({ hooks }) } }))
        .toMatchObject([{ code: "unsafe-path", path: path + "#hooks" }]);
    }
  });

  it("maps OpenCode local argv, environment and remote URL without inventing optional fields", () => {
    const mcpServers = { ...manifest.mcpServers, minimal: { command: "/bin/example" }, other: { url: remote.url } };
    expect(contents(compilePluginBundle({ ...manifest, mcpServers }, "opencode"))).toEqual({
      "opencode.json": {
        $schema: "https://opencode.ai/config.json",
        mcp: {
          sample: { type: "local", command: [stdio.command, ...stdio.args], enabled: true, environment: stdio.env },
          docs: { type: "remote", url: remote.url, enabled: true },
          minimal: { type: "local", command: ["/bin/example"], enabled: true },
          other: { type: "remote", url: remote.url, enabled: true },
        },
      },
    });
  });

  it("keeps optional paths absent on minimal manifests and respects selected target order", () => {
    const minimal = { name: "a", version: "0.0.0", description: "A", mcpServers: { app: { command: "/bin/app" } } };
    const selected = compileAllPluginBundles(minimal, ["cursor", "antigravity", "codex"]);
    expect(selected.map(bundle => bundle.target)).toEqual(["cursor", "antigravity", "codex"]);
    expect(contents(selected[0]!)[".cursor-plugin/plugin.json"]).not.toHaveProperty("skills");
    expect(contents(selected[1]!)["plugin.json"]).toEqual({ name: "a", version: "0.0.0", description: "A" });
    expect(contents(selected[2]!)[".codex-plugin/plugin.json"].skills).toBe("./skills/");
    expect(() => compilePluginBundle(manifest, "unknown" as PluginTarget)).toThrow(TypeError);
  });

  it("is deterministic across key order, frozen inputs and ambient plugin roots without contacting servers", () => {
    const before = structuredClone(manifest);
    const fetch = vi.fn(() => { throw new Error("Unexpected network request"); });
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("PLUGIN_ROOT", "/ambient");
    try {
      const first = compileAllPluginBundles(Object.freeze(manifest));
      expect(first.map(bundle => bundle.target)).toEqual(targets);
      vi.stubEnv("PLUGIN_ROOT", "/moved");
      const sample = { ...stdio, env: { LANGUAGE: "en", MODE: "test" } };
      expect(compileAllPluginBundles({ ...manifest, mcpServers: { docs: remote, sample } })).toEqual(first);
      expect(manifest).toEqual(before);
      for (const { target, files, diagnostics } of first) {
        expect(diagnostics).toEqual([]);
        expect(diagnosePluginBundle({ manifest, compiledFiles: files })).toEqual([]);
        expect(verifyPluginLink({
          target, serverName: "sample", configJson: files[paths[target]]!, expectedCommand: stdio.command,
        }).linked).toBe(true);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});

describe("standalone MCP configuration", () => {
  it("emits VS Code servers with editor transport types and no bundle metadata", () => {
    const format = (server: PortableMcpServer) => formatStandaloneMcpConfig("my.tools", server, "vscode");
    const local = { type: "stdio", command: stdio.command, args: stdio.args, env: { LANGUAGE: "en", MODE: "test" } };
    expect(format(stdio)).toEqual({
      target: "vscode", format: "json", content: JSON.stringify({ servers: { "my.tools": local } }, null, 2) + "\n",
    });
    expect(JSON.parse(format({ command: "node" }).content)).toEqual({
      servers: { "my.tools": { type: "stdio", command: "node" } },
    });
    for (const type of ["http", "streamable-http", "remote", "sse", undefined] as const) {
      const server = type ? { type, url: remote.url } : { url: remote.url };
      expect(JSON.parse(format(server).content)).toEqual({
        servers: { "my.tools": { type: type === "sse" ? "sse" : "http", url: remote.url } },
      });
    }
  });

  it.each(["antigravity", "claude", "cursor", "generic", "opencode"] as const)(
    "uses the %s bundle server mapping without plugin metadata", target => {
      const host = target === "generic" ? "claude" : target;
      for (const server of [stdio, remote, { command: "node" }, { url: remote.url }]) {
        const mcpServers = { "my.tools": server };
        const bundle = compilePluginBundle({ ...common, mcpServers }, host);
        const file = bundle.files[paths[host]]!;
        const content = host === "opencode" ? JSON.stringify({ mcp: JSON.parse(file).mcp }, null, 2) + "\n" : file;
        expect(formatStandaloneMcpConfig("my.tools", server, target)).toEqual({ target, format: "json", content });
      }
    },
  );

  it("quotes dotted server names and escapes Codex commands, arguments, environment keys and values", () => {
    const server = {
      type: "stdio", command: "C:\\Program Files\\node.exe", args: ['say "hello"', "a\\b", "", "🌍"],
      env: { MODE: "test", "a.b": "one\ntwo\r\t", 'a "key"': 'a\\b"c', "a b": "\u0001\b\f\u007f" },
    } as const;
    expect(formatStandaloneMcpConfig("my.tools", server, "codex")).toEqual({
      target: "codex", format: "toml",
      content: [
        '[mcp_servers."my.tools"]',
        'command = "C:\\\\Program Files\\\\node.exe"',
        'args = ["say \\"hello\\"", "a\\\\b", "", "🌍"]',
        "",
        '[mcp_servers."my.tools".env]',
        'MODE = "test"',
        '"a \\"key\\"" = "a\\\\b\\"c"',
        '"a b" = "\\u0001\\b\\f\\u007f"',
        '"a.b" = "one\\ntwo\\r\\t"',
        "",
      ].join("\n"),
    });
  });

  it("preserves optional Codex fields and emits only the URL for remote transports", () => {
    const header = "[mcp_servers.my-tools_1]\n";
    const format = (server: PortableMcpServer) => formatStandaloneMcpConfig("my-tools_1", server, "codex");
    expect(format({ command: "node" }).content).toBe(header + 'command = "node"\n');
    expect(format({ command: "node", args: [], env: {} }).content)
      .toBe(header + 'command = "node"\nargs = []\n\n[mcp_servers.my-tools_1.env]\n');
    expect(format(remote)).toEqual({
      target: "codex", format: "toml", content: header + 'url = "https://example.org/mcp"\n',
    });
    expect(() => format({ command: "node", args: ["\ud800"] })).toThrow(TypeError);
  });

  it("applies the same input boundaries before rendering any target without invoking getters", () => {
    const getter = vi.fn(() => "node");
    const invalid = [
      { command: "" }, { command: "../node" }, { command: "bad\ncommand" }, { command: "node", args: [1] },
      { command: "node", args: ["--file=../app"] }, { command: "node", env: { "a=b": "value" } },
      { command: "node", env: { KEY: "a\0b" } }, { command: "node", url: remote.url },
      { url: "file:///app" }, { url: "https:///app" }, { type: "stdio", url: remote.url },
      Object.defineProperty({}, "command", { enumerable: true, get: getter }),
    ];
    for (const target of [...targets, "generic", "vscode"] as const) {
      for (const name of ["", "__proto__", "constructor", "a..b", "../app", "x]\n[other", "bad key"]) {
        expect(() => formatStandaloneMcpConfig(name, stdio, target)).toThrow(TypeError);
      }
      for (const server of invalid) {
        expect(() => formatStandaloneMcpConfig("app", server as PortableMcpServer, target)).toThrow(TypeError);
      }
    }
    expect(getter).not.toHaveBeenCalled();
    expect(() => formatStandaloneMcpConfig("app", stdio, "unknown" as PluginTarget)).toThrow(TypeError);
  });
});

describe("plugin input boundaries", () => {
  it.each(["", "../app", "App", "a b", "-a", "a-", "a--b", "a_b", "a/b", "a\\b", "a\n", "a\0"])(
    "rejects invalid slugs %j", name => {
      expect(() => compilePluginBundle({ ...manifest, name }, "claude")).toThrow(TypeError);
    },
  );

  it.each(["", "v1.0.0", "1.0", "01.0.0", "1.00.0", "1.0.01", "1.0.0-", "1.0.0+",
    "1.0.0-a..b", "1.0.0+a..b", "1.0.0-01", "1.0.0-a.02", "1.0.0-a_b", "1.0.0\n", "1.0.0+foo bar"])(
    "rejects malformed versions %j in both compiler and doctor", version => {
      const invalid = { ...manifest, version };
      expect(() => compilePluginBundle(invalid, "cursor")).toThrow(TypeError);
      for (const input of [{ manifest: invalid, previousVersion: "0.1.0" }, { manifest, previousVersion: version }]) {
        expect(diagnosePluginBundle(input)).toMatchObject([{ code: "stale-version", severity: "error" }]);
      }
    },
  );

  it.each(["", ".", "..", "./../out", "a/../b", "/root", "//host/share", "C:/root", "a\\b", "a\nb", "a\0b", "a\u007fb"])(
    "rejects unsafe asset, directory, marketplace and virtual file paths %j", path => {
      for (const field of ["skillsDir", "commandsDir", "rulesDir", "logo", "hooks"]) {
        const input = { ...manifest, [field]: path };
        expect(() => compilePluginBundle(input, "opencode")).toThrow(TypeError);
        expect(diagnosePluginBundle({ manifest: input })).toMatchObject([{ code: "unsafe-path", path: field }]);
      }
      expect(() => compilePluginBundle(manifest, "codex", {
        marketplace: { name: "team", sourcePath: path },
      })).toThrow(TypeError);
      expect(diagnosePluginBundle({ manifest, compiledFiles: { [path]: "{}" } }))
        .toMatchObject([{ code: "unsafe-path", severity: "error", path }]);
    },
  );

  it("checks nested assets and compiled plugin references even when the file names are safe", () => {
    for (const ui of [{ logo: "../logo" }, { composerIcon: "/icon" }, { screenshots: ["valid", "a/../b"] }]) {
      expect(() => compilePluginBundle({ ...manifest, interface: ui }, "codex")).toThrow(TypeError);
    }
    const compiledFiles = {
      ".claude-plugin/plugin.json": JSON.stringify({ mcpServers: "../config.json", skills: ["./skills", "/tmp"] }),
      ".agents/plugins/marketplace.json": JSON.stringify({ plugins: [{ source: { path: "a/../b" } }] }),
    };
    expect(diagnosePluginBundle({ manifest, compiledFiles }).map(issue => issue.code))
      .toEqual(["unsafe-path", "unsafe-path", "unsafe-path"]);
  });

  it("rejects traversal and NUL in launcher paths and detects edits to compiled commands", () => {
    for (const arg of ["../app.js", "lib/../app.js", "--file=..\\app.js", "a\0b", "./bad\nfile"]) {
      const mcpServers = { app: { command: "/bin/node", args: [arg] } };
      expect(() => compilePluginBundle({ ...manifest, mcpServers }, "claude")).toThrow(TypeError);
    }
    const compiledFiles = {
      ".mcp.json": JSON.stringify({ mcpServers: { sample: { command: "../tool" } } }),
      "opencode.json": JSON.stringify({ mcp: { sample: { type: "local", command: [stdio.command, "../app.js"] } } }),
    };
    expect(diagnosePluginBundle({ manifest, compiledFiles })).toMatchObject([
      { code: "unsafe-path", path: ".mcp.json#mcpServers.sample.command" },
      { code: "unsafe-path", path: "opencode.json#mcp.sample.command[1]" },
    ]);
  });

  it.each(["lib/bad\nfile.js", "--file=lib/bad\tfile.js", "scripts\\bad\rfile.js", "bad\u007ffile.js"])(
    "rejects control characters in ordinary relative arguments %j at every boundary", arg => {
      const app = { command: "/bin/node", args: [arg] };
      const input = { ...manifest, mcpServers: { app } };
      expect(diagnosePluginBundle({ manifest: input })).toMatchObject([
        { code: "unsafe-path", severity: "error", path: "mcpServers.app.args[0]" },
      ]);
      for (const target of targets) {
        expect(() => compilePluginBundle(input, target)).toThrow(TypeError);
        const configJson = JSON.stringify(target === "opencode"
          ? { mcp: { app: { type: "local", command: [app.command, arg], enabled: true } } }
          : { mcpServers: { app } });
        expect(diagnosePluginBundle({ manifest, compiledFiles: { [paths[target]]: configJson } }))
          .toMatchObject([{ code: "unsafe-path", severity: "error" }]);
        expect(verifyPluginLink({
          target, configJson, serverName: "app", expectedCommand: app.command, expectedArgs: [arg],
        })).toEqual({ linked: false, reasons: ["Invalid command arguments"] });
      }
    },
  );

  it("rejects unsafe, inherited, empty and malformed server maps without executing accessors", () => {
    const getter = vi.fn(() => stdio);
    const maps = [
      {}, null, [], Object.create({ inherited: stdio }), Object.defineProperty({}, "tool", { enumerable: true, get: getter }),
      ...["__proto__", "prototype", "constructor", "", ".", "..", "../app", "a/b", "a\\b", "a\n", "bad key"]
        .map(name => ({ [name]: stdio })),
      ...[{}, null, { command: "" }, { command: "../node" }, { command: "a\0b" }, { command: "node", args: [1] },
        { command: "node", env: [] }, { command: "node", env: { MODE: 1 } }, { command: "node", url: remote.url },
        { command: "node", env: { ["__proto__"]: "value" } }, { command: "node", env: { A: "x\0" } },
        { type: "http", command: "node" }, { url: "file:///app" }, { url: "https:///app" }, { url: "not a URL" },
        { url: remote.url, args: [] }, { type: "stdio", url: remote.url }].map(tool => ({ tool })),
    ];
    for (const mcpServers of maps) {
      expect(() => compilePluginBundle({ ...manifest, mcpServers }, "codex")).toThrow(TypeError);
    }
    expect(getter).not.toHaveBeenCalled();
  });
});

describe("static plugin doctor", () => {
  it("orders SemVer releases and prereleases losslessly, ignoring build metadata", () => {
    const ascending = [
      "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.2", "1.0.0-alpha.10", "1.0.0-alpha.beta",
      "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0",
      "2.0.0-9007199254740992", "2.0.0-9007199254740993", "2.0.0-01a+000012", "2.0.0-A", "2.0.0-a",
      "9007199254740992.0.0", "9007199254740993.0.0",
    ];
    for (const [i, version] of ascending.entries()) {
      expect(compilePluginBundle({ ...manifest, version }, "claude").diagnostics).toEqual([]);
      for (const [j, previousVersion] of ascending.entries()) {
        const issues = diagnosePluginBundle({ manifest: { ...manifest, version }, previousVersion });
        expect(issues.map(issue => issue.code), version + " vs " + previousVersion).toEqual(i > j ? [] : ["stale-version"]);
      }
    }
    expect(diagnosePluginBundle({ manifest: { ...manifest, version: "1.0.0+002" }, previousVersion: "1.0.0+001" }))
      .toMatchObject([{ code: "stale-version", severity: "error" }]);
  });

  it.each(["PLUGIN_ROOT", "CLAUDE_PLUGIN_ROOT", "CODEX_PLUGIN_ROOT", "CURSOR_PLUGIN_ROOT", "ANTIGRAVITY_PLUGIN_ROOT"])(
    "finds literal %s across stdio fields and compiled MCP formats", variable => {
      const root = "$" + "{" + variable + "}";
      const server = { command: root + "/node", args: ["--file=" + root + "/main.js"], env: { ROOT: root } };
      const input = { ...manifest, mcpServers: { app: server } };
      const issues = diagnosePluginBundle({ manifest: input }).filter(issue => issue.code === "literal-plugin-root");
      expect(issues.map(issue => issue.path)).toEqual([
        "mcpServers.app.command", "mcpServers.app.args[0]", "mcpServers.app.env.ROOT",
      ]);
      expect(issues.every(issue => issue.severity === "error")).toBe(true);
      for (const target of targets) {
        const bundle = compilePluginBundle(input, target);
        expect(bundle.diagnostics.filter(issue => issue.code === "literal-plugin-root")).toEqual(issues);
        const compiledFiles = { ...bundle.files, "notes.txt": root };
        expect(diagnosePluginBundle({ manifest, compiledFiles })).toMatchObject([
          { code: "literal-plugin-root", severity: "error", path: paths[target] },
          { code: "relative-command", severity: "warning" },
        ]);
      }
    },
  );

  it("detects JSON escapes and malformed config literals without flagging unrelated files or variables", () => {
    const compiledFiles = {
      ".mcp.json": '{"mcpServers":{"x":{"command":"\\u0024{PLUGIN_ROOT}/node"}}}',
      "nested/mcp_config.json": "invalid ${PLUGIN_ROOT}",
      "mcp.json": '{"mcpServers":{"x":{"command":"${SOME_PLUGIN_ROOT}/node"}}}',
      "other.json": "${PLUGIN_ROOT}",
    };
    expect(diagnosePluginBundle({ manifest, compiledFiles })).toMatchObject([
      { code: "literal-plugin-root", path: ".mcp.json" },
      { code: "relative-command", path: ".mcp.json#mcpServers.x.command" },
      { code: "literal-plugin-root", path: "nested/mcp_config.json" },
      { code: "relative-command", path: "mcp.json#mcpServers.x.command" },
    ]);
  });

  it.each([
    "", "<html>", '<html data-build="1.0.1">', '<!-- <html data-build="1.0.0"> --><html>',
    '<html data-build="old"><script>const x = \'<html data-build="1.0.0">\'</script>',
    '<script>let x = "<html data-build=1.0.0>"</script>', '<html title=\' data-build="1.0.0"\'>',
    '<html data-build=1.0.0 DATA-BUILD="1.0.0">', '<html data-build="1.0.0" / >', '<html data-build="1.0.0"',
    '<html data-build="1.0.0">', "<!-- prolog -->\n<!doctype html><HTML lang=en DATA-build = '1.0.0'>",
    '<html title="a > b" hidden data-build=1.0.0><script>const x = "<html data-build=old>"</script>',
  ])("agrees with the snapshot parser on the root attribute in %j", html => {
    const issues = diagnosePluginBundle({ manifest, htmlSnapshots: [{ uri, html }] });
    const snapshot = () => snapshotAppHtml({ build: manifest.version, html });
    if (issues.length) {
      expect(issues).toMatchObject([{ code: "data-build-mismatch", severity: "error", path: uri }]);
      expect(snapshot).toThrow(html ? TypeError : RangeError);
    } else {
      expect(snapshot().build).toBe(manifest.version);
    }
  });

  it("checks every declared surface and applies expected builds per HTML snapshot", () => {
    const surfaces = [uri, { uri: "ui://app" }, "ui://", "https://app", "ui:///app", "ui://bad host", { uri: "ui://[" },
      "ui://a%", "ui://example/bad%zz", "ui://example/a%20b"];
    const html = '<html data-build="release-1">';
    const diagnostics = compilePluginBundle({ ...manifest, surfaces }, "antigravity", {
      htmlSnapshots: [{ uri, html, expectedBuild: "release-1" }, { uri: "ui://app", html }],
    }).diagnostics;
    expect(diagnostics.filter(issue => issue.code === "invalid-surface-uri")).toHaveLength(7);
    expect(diagnostics.filter(issue => issue.code === "data-build-mismatch")).toMatchObject([{ path: "ui://app" }]);
    expect(diagnostics.every(issue => issue.severity === "error")).toBe(true);
  });

  it("warns for PATH lookups and relative executables, with a strict error mode across platforms", () => {
    const mcpServers = {
      ...manifest.mcpServers, python: { command: "python" }, local: { command: "./bin/node" },
      win: { command: "C:\\bin\\node.exe" }, unc: { command: "\\\\host\\share\\node.exe" },
      driveRelative: { command: "D:node.exe" },
    };
    const input = { ...manifest, mcpServers };
    for (const requireAbsoluteCommand of [false, true]) {
      const issues = diagnosePluginBundle({ manifest: input, requireAbsoluteCommand });
      expect(issues.map(issue => issue.path)).toEqual([
        "mcpServers.python.command", "mcpServers.local.command", "mcpServers.driveRelative.command",
      ]);
      expect(issues.every(issue => issue.code === "relative-command" &&
        issue.severity === (requireAbsoluteCommand ? "error" : "warning"))).toBe(true);
    }
    expect(compilePluginBundle(input, "opencode").diagnostics.map(issue => issue.severity))
      .toEqual(["warning", "warning", "warning"]);
  });
});

describe("installed plugin links", () => {
  it.each(targets)("checks the %s command, ordered arguments and required environment without echoing values", target => {
    const configJson = compilePluginBundle(manifest, target).files[paths[target]]!;
    const expected: PluginLinkExpectation = {
      target, configJson, serverName: "sample", expectedCommand: stdio.command,
      expectedArgs: stdio.args, requiredEnv: { MODE: "test" },
    };
    expect(verifyPluginLink(expected)).toEqual({ linked: true, reasons: [] });
    expect(verifyPluginLink({ ...expected, requiredEnv: ["LANGUAGE"] }).linked).toBe(true);
    for (const change of [
      { serverName: "missing" }, { serverName: "docs" }, { expectedCommand: "/bin/other" },
      { expectedArgs: [...stdio.args].reverse() }, { expectedArgs: [] }, { expectedArgs: [...stdio.args, "extra"] },
      { requiredEnv: ["missing"] }, { requiredEnv: { MODE: "different" } },
    ]) {
      const result = verifyPluginLink({ ...expected, ...change });
      expect(result.linked).toBe(false);
      expect(result.reasons.length).toBeGreaterThan(0);
    }
    const result = verifyPluginLink({
      ...expected, expectedCommand: "other", expectedArgs: [], requiredEnv: { MODE: "private-value" },
    });
    expect(result.reasons).toHaveLength(3);
    expect(result.reasons.join(" ")).not.toMatch(/private-value|test|server\.js/);
  });

  it("fails closed for invalid JSON, inherited names, malformed fields, disabled entries and mixed layouts", () => {
    const expected = { target: "claude", serverName: "app", expectedCommand: "node" } as const;
    const local = { command: "node" };
    const config = (app: unknown) => JSON.stringify({ mcpServers: { app } });
    expect(verifyPluginLink({ ...expected, configJson: config(local), expectedArgs: [] }).linked).toBe(true);
    for (const configJson of [
      "bad JSON", "null", "[]", "{}", '{"mcpServers":[]}', config(null), config([]),
      ...[{ command: ["node"] }, { args: null }, { args: [1] }, { args: "x" }, { env: [] }, { env: { A: 1 } },
        { type: "http" }, { url: remote.url }, { disabled: true }, { enabled: false }, { enabled: "false" },
        { disabled: null }, { args: ["a\0b"] }]
        .map(fields => config({ ...local, ...fields })),
    ]) {
      expect(verifyPluginLink({ ...expected, configJson }).linked).toBe(false);
    }
    for (const name of ["constructor", "prototype", "__proto__"]) {
      const configJson = JSON.stringify({ mcpServers: { [name]: local } });
      expect(verifyPluginLink({ ...expected, serverName: name, configJson }).linked).toBe(false);
    }
    for (const app of [{ command: "node" }, { type: "remote", command: ["node"] },
      { type: "local", command: [] }, { type: "local", command: ["node"], enabled: false }]) {
      const configJson = JSON.stringify({ mcp: { app } });
      expect(verifyPluginLink({ ...expected, target: "opencode", configJson }).linked).toBe(false);
    }
    expect(verifyPluginLink({ ...expected, target: "opencode", configJson: config(local) }).linked).toBe(false);
    expect(verifyPluginLink({ ...expected, target: "codex", configJson: config({ ...local, type: "stdio" }) }).linked)
      .toBe(false);
  });
});
