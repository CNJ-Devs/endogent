import json
import unittest
from copy import deepcopy

from support import assert_ts
from endogent.plugins import (
    TARGETS, compile_all_plugin_bundles, compile_plugin_bundle, diagnose_plugin_bundle,
    format_standalone_mcp_config, verify_plugin_link,
)


LOCAL = {"type": "stdio", "command": "/bin/python3", "args": ["./server.py", "--stdio"],
         "env": {"MODE": "test", "LANGUAGE": "en"}}
REMOTE = {"type": "sse", "url": "https://example.org/mcp"}
MANIFEST = {
    "name": "sample-tools", "description": "示例", "version": "1.2.3-rc.2",
    "author": {"name": "Example", "email": "sample@example.org"}, "keywords": ["tools"],
    "displayName": "Tools", "logo": "icons/logo.png", "suggestedPrompts": ["Open"],
    "skillsDir": "skills/", "commandsDir": "commands", "rulesDir": "./rules", "hooks": "hooks.json",
    "interface": {"screenshots": ["images/view.png"], "displayName": "Tools", "composerIcon": "./icon.png"},
    "mcpServers": {"tools": LOCAL, "docs": REMOTE}, "surfaces": [{"uri": "ui://app/view.html"}],
}


class PluginCompiler(unittest.TestCase):
    def test_all_bundle_files_and_marketplace_bytes(self):
        before = deepcopy(MANIFEST)
        options = {"marketplace": {"name": "example", "displayName": "Example", "sourcePath": "plugins/app"}}
        bundles = compile_all_plugin_bundles(MANIFEST, options=options)
        assert_ts(self, "plugins", "compileAllPluginBundles", [MANIFEST, list(TARGETS), options], bundles)
        self.assertEqual(MANIFEST, before)
        self.assertEqual([bundle["target"] for bundle in bundles], list(TARGETS))
        for bundle in bundles:
            self.assertEqual(bundle["diagnostics"], [])
            self.assertEqual(diagnose_plugin_bundle({"manifest": MANIFEST, "compiledFiles": bundle["files"]}), [])
        reversed_servers = dict(reversed(list(MANIFEST["mcpServers"].items())))
        self.assertEqual(compile_all_plugin_bundles({**MANIFEST, "mcpServers": reversed_servers}, options=options),
                         bundles)

    def test_inline_hooks_and_optional_fields(self):
        manifest = {"name": "a", "version": "0.0.1", "description": "A",
                    "hooks": {"SessionStart": [{"hooks": [{"command": "echo ready", "type": "command", "timeout": 2.0}]}]},
                    "mcpServers": {"minimal": {"command": "node"}, "other": {"url": REMOTE["url"]}}}
        targets = ["cursor", "antigravity", "codex", "claude", "opencode"]
        bundles = compile_all_plugin_bundles(manifest, targets)
        assert_ts(self, "plugins", "compileAllPluginBundles", [manifest, targets], bundles)
        for bundle in bundles:
            self.assertEqual(any("SessionStart" in text for text in bundle["files"].values()),
                             bundle["target"] == "claude")
        with self.assertRaises(TypeError):
            compile_plugin_bundle({**manifest, "unexpected": True}, "claude")

    def test_standalone_bytes_including_toml_escaping(self):
        server = {"command": r"C:\Program Files\python.exe", "type": "stdio",
                  "args": ['say "hello"', "🌍", ""],
                  "env": {"a.b": "one\ntwo\r\t", 'a "key"': 'a\\b"c', "a b": "\x01\b\f\x7f",
                          "MODE": "test", "10": "ten", "2": "two", "\ue000": "bmp", "🌍": "emoji"}}
        for target in (*TARGETS, "generic", "vscode"):
            for data in (server, REMOTE):
                with self.subTest(target=target, transport=data["type"]):
                    args = ["my.tools", data, target]
                    result = format_standalone_mcp_config(*args)
                    assert_ts(self, "plugins", "formatStandaloneMcpConfig", args, result)
                    self.assertTrue(result["content"].endswith("\n"))
        empty = format_standalone_mcp_config("tool", {"command": "node", "args": [], "env": {}}, "codex")
        self.assertIn("args = []\n\n[mcp_servers.tool.env]\n", empty["content"])
        with self.assertRaises(TypeError):
            format_standalone_mcp_config("tool", {"command": "node", "args": ["\ud800"]}, "codex")

    def test_input_boundaries_precede_emission(self):
        for name in ("constructor", "__proto__", "a..b", "bad key", "x]\n[other"):
            with self.assertRaises(TypeError):
                format_standalone_mcp_config(name, LOCAL, "codex")
        for item in ({"command": ""}, {"command": "a/../b"}, {**LOCAL, "args": ["--file=..\\x"]},
                     {**LOCAL, "env": {"K": "a\0b"}}, {**LOCAL, "env": {"X=Y": "v"}}, {**LOCAL, **REMOTE},
                     {"url": "file:///x"}, {"url": "https:///x"}, {"url": "https://example.org:65536"},
                     {"url": "https://127.0.0.256/"}, {"url": "https://bad.123/"},
                     {"url": "https://[v1.test]"}, {"url": "https://xn--a.com/"}):
            for target in (*TARGETS, "generic", "vscode"):
                with self.assertRaises(TypeError):
                    format_standalone_mcp_config("app", item, target)
            with self.assertRaises(TypeError):
                compile_plugin_bundle({**MANIFEST, "mcpServers": {"app": item}}, "claude")
        for invalid in ({"logo": "/icon"}, {"skillsDir": "../skills"}, {"hooks": None},
                        {"interface": {"screenshots": ["a/../b"]}}, {"version": "1.0.0-01"}, {"name": "A"}):
            with self.assertRaises(TypeError):
                compile_plugin_bundle({**MANIFEST, **invalid}, "opencode")
        with self.assertRaises(TypeError):
            compile_plugin_bundle(MANIFEST, "codex", {"marketplace": {"name": "team", "sourcePath": "../out"}})
        with self.assertRaises(TypeError):
            compile_plugin_bundle({**MANIFEST, "interface": {"screenshots": "../out"}}, "codex")
        cycle = {}
        cycle["cycle"] = cycle
        with self.assertRaises(TypeError):
            compile_plugin_bundle({**MANIFEST, "hooks": cycle}, "claude")


class PluginDiagnostics(unittest.TestCase):
    def test_semver_precedence_and_release_markers(self):
        versions = ("1.0.0-alpha.2", "1.0.0-alpha.10", "1.0.0-alpha.x", "1.0.0",
                    "9007199254740992.0.0", "9007199254740993.0.0")
        for i, version in enumerate(versions):
            for j, previous in enumerate(versions):
                data = {"manifest": {**MANIFEST, "version": version}, "previousVersion": previous}
                issues = diagnose_plugin_bundle(data)
                self.assertEqual([issue["code"] for issue in issues], [] if i > j else ["stale-version"])
        builds = [{"uri": "ui://a", "html": "\ufeff<!-- license --><HTML data-build='r1'>", "expectedBuild": "r1"},
                  {"uri": "ui://b", "html": "<!-- <html data-build='1.2.3-rc.2'> --><html>"}]
        issues = diagnose_plugin_bundle({"manifest": MANIFEST, "htmlSnapshots": builds})
        self.assertEqual([issue["path"] for issue in issues], ["ui://b"])

    def test_manifest_and_compiled_diagnostics(self):
        manifest = {**MANIFEST, "surfaces": ["ui://app/a%20b", "ui://", "ui://user@app", "ui://app/%zz"],
                    "mcpServers": {"app": {"command": "node", "env": {"ROOT": "${PLUGIN_ROOT}"}}}}
        options = {"previousVersion": "1.2.3-rc.10", "requireAbsoluteCommand": True,
                   "htmlSnapshots": [{"uri": "ui://app", "html": "<html data-build=other>"}]}
        bundle = compile_plugin_bundle(manifest, "codex", options)
        assert_ts(self, "plugins", "compilePluginBundle", [manifest, "codex", options], bundle)
        self.assertEqual([issue["code"] for issue in bundle["diagnostics"]],
                         ["stale-version", "relative-command", "literal-plugin-root",
                          *["invalid-surface-uri"] * 3, "data-build-mismatch"])
        compiled = {
            ".mcp.json": r'{"mcpServers":{"x":{"command":"\u0024{PLUGIN_ROOT}/node"}}}',
            "opencode.json": '{"mcp":{"tools":{"command":["/bin/python3","../app.py"]}}}',
            ".claude-plugin/plugin.json": '{"mcpServers":"../config","skills":["./skills","/tmp"]}',
            ".agents/plugins/marketplace.json": '{"plugins":[{"source":{"path":"a/../b"}}]}',
        }
        data = {"manifest": MANIFEST, "compiledFiles": compiled}
        assert_ts(self, "plugins", "diagnosePluginBundle", [data], diagnose_plugin_bundle(data))

    def test_installed_links_require_enabled_local_launchers(self):
        for bundle in compile_all_plugin_bundles(MANIFEST):
            config = list(bundle["files"].values())[-1]
            data = {"target": bundle["target"], "serverName": "tools", "configJson": config,
                    "expectedCommand": LOCAL["command"], "expectedArgs": LOCAL["args"], "requiredEnv": ["MODE"]}
            self.assertEqual(verify_plugin_link(data), {"linked": True, "reasons": []})
            data.update(expectedArgs=[], requiredEnv={"MODE": "private-value"})
            result = verify_plugin_link(data)
            self.assertFalse(result["linked"])
            self.assertNotIn("private-value", str(result))
            assert_ts(self, "plugins", "verifyPluginLink", [data], result)
        for extra in ({"enabled": 1}, {"disabled": None}, {"type": "http"}, {"args": ["../a"]}, {"env": []}):
            config = json.dumps({"mcpServers": {"tools": {**LOCAL, **extra}}})
            data = {"target": "claude", "serverName": "tools", "configJson": config, "expectedCommand": LOCAL["command"]}
            self.assertFalse(verify_plugin_link(data)["linked"])
