import unittest
from unittest.mock import patch

from support import assert_ts, fixture
from endogent import hosts
from endogent.contracts import APP_EXTENSION, APP_MIME_TYPE


APPS = {"extensions": {APP_EXTENSION: {"mimeTypes": [APP_MIME_TYPE]}}}
URI = "ui://example/view.html"


class HostProfiles(unittest.TestCase):
    def test_complete_matrix_and_golden_profiles(self):
        assert_ts(self, "hosts", "HOST_PROFILES", [], hosts.HOST_PROFILES)
        for row in hosts.HOST_PROFILES:
            hints = {"explicitHost": row["host"], "entrypoint": row["entrypoint"]}
            self.assertFalse(any(hosts.resolve_host_profile(hints)["features"].values()))
            enabled = hosts.resolve_host_profile({**hints, "capabilities": APPS})
            self.assertEqual(enabled, {**row, "version": "unknown"})
        for row in fixture("host")["profiles"]:
            hints = {"clientInfo": {"name": row["host"], "version": row["version"]},
                     "entrypoint": row["entrypoint"], "capabilities": APPS}
            result = hosts.resolve_host_profile(hints)
            assert_ts(self, "hosts", "resolveHostProfile", [hints], result)
            self.assertLessEqual(row["features"].items(), result["features"].items())

    def test_detection_and_entrypoint_precedence(self):
        for hints in [
            {},
            {"explicitHost": "Cursor", "clientInfo": {"name": "VS Code", "version": "1"}},
            {"clientInfo": {"name": "OpenAI.ChatGPT_Web"}, "env": {"CODEX_CLI": "1"}},
            {"clientInfo": {"name": "codex_cli_rs"}},
            {"clientInfo": {"name": "local-agent-mode-sample-cli"}, "env": {"CLAUDECODE": "1"}},
            {"clientInfo": {"name": "GitHub Copilot CLI"}},
            {"env": {"TERM_PROGRAM": "VSCode", "CURSOR_AGENT": "1", "VSCODE_PID": "1"}},
            {"env": {"OPENCODE_CLIENT": "cli"}},
            {"capabilities": {"openai/ui": {}, "claude/channel": True}},
            {"capabilities": {"experimental": {"claude/channel": {}}}},
            {"capabilities": {APP_EXTENSION: True}},
            {"capabilities": {"extensions": {"com.google.antigravity/ui": {}}}},
        ]:
            with self.subTest(hints=hints):
                assert_ts(self, "hosts", "detectHost", [hints], hosts.detect_host(hints))
                hints.setdefault("capabilities", APPS)
                assert_ts(self, "hosts", "resolveHostProfile", [hints], hosts.resolve_host_profile(hints))

        with patch.dict("os.environ", CODEX_THREAD_ID="ambient"):
            self.assertEqual(hosts.detect_host(), {"host": "universal", "source": "fallback"})
        for name in ("cursorless", "other-chatgpt", "code", "copilot", "local-agent-mode- "):
            self.assertIsNone(hosts.normalize_host_id(name))
            with self.assertRaises(ValueError):
                hosts.detect_host({"explicitHost": name})

    def test_grok_build_and_cursor_aliases(self):
        for name, entrypoint in [
            ("Cursor", "ide"),
            ("cursor-ide", "ide"),
            ("cursor-cli", "cli"),
            ("cursor-agent", "cli"),
            ("Cursor-VSCode", "ide"),
            ("Cursor TUI", "cli"),
            ("Grok Build", "ide"),
            ("grok-build", "ide"),
            ("grok_build", "ide"),
            ("grok.build", "ide"),
            ("grokbuild", "ide"),
            ("Grok Build IDE", "ide"),
            ("grok-build-vscode", "ide"),
            ("Grok Build CLI", "cli"),
            ("Grok Build TUI", "cli"),
            ("Grok Build Agent", "cli"),
        ]:
            with self.subTest(name=name):
                assert_ts(self, "hosts", "isCursorClient", [name], hosts.is_cursor_client(name))
                self.assertTrue(hosts.is_cursor_client(name))
                assert_ts(self, "hosts", "normalizeHostId", [name], hosts.normalize_host_id(name))
                self.assertEqual(hosts.normalize_host_id(name), "cursor")
                for hints in ({"clientInfo": {"name": name}}, {"explicitHost": name}):
                    detected = hosts.detect_host(hints)
                    assert_ts(self, "hosts", "detectHost", [hints], detected)
                    self.assertEqual(detected["host"], "cursor")
                    resolved = hosts.resolve_host_profile({**hints, "capabilities": APPS})
                    assert_ts(self, "hosts", "resolveHostProfile", [{**hints, "capabilities": APPS}], resolved)
                    self.assertEqual(resolved, hosts.cursor_profile(entrypoint, "unknown"))

        self.assertFalse(hosts.is_vscode_client("grok-build-vscode"))

        for hints, expected_host, expected_entrypoint in [
            ({"env": {"GROK_BUILD_TRACE_ID": "trace-1"}}, "cursor", "ide"),
            ({"env": {"GROK_BUILD_SESSION_ID": "session-1"}}, "cursor", "ide"),
            ({"env": {"GROK_BUILD_TRACE_ID": "trace-1", "TERM_PROGRAM": "vscode", "VSCODE_PID": "1"}}, "cursor", "ide"),
            ({"env": {"GROK_BUILD_CLI": "1"}}, "cursor", "cli"),
            ({"env": {"GROK_BUILD_AGENT": "1"}}, "cursor", "cli"),
            ({"env": {"GROK_BUILD_TRACE_ID": "trace-1", "GROK_BUILD_CLI": "1"}}, "cursor", "cli"),
            ({"env": {"GROK_BUILD_SESSION_ID": "session-1", "GROK_BUILD_AGENT": "1"}}, "cursor", "cli"),
            ({"env": {"TERM_PROGRAM": "vscode", "GROK_BUILD_AGENT": "1", "VSCODE_PID": "1"}}, "cursor", "cli"),
            ({"env": {"TERM_PROGRAM": "Grok Build", "VSCODE_PID": "1"}}, "cursor", "ide"),
            ({"env": {"TERM_PROGRAM": "Grok Build CLI", "VSCODE_PID": "1"}}, "cursor", "cli"),
            ({"env": {"TERM_PROGRAM": "Grok Build TUI", "VSCODE_PID": "1"}}, "cursor", "cli"),
            ({"env": {"TERM_PROGRAM": "Grok Build Agent", "VSCODE_PID": "1"}}, "cursor", "cli"),
            ({"clientInfo": {"name": "Grok Build", "version": "3.37.9"}, "env": {"GROK_BUILD_CLI": "1"}}, "cursor", "cli"),
            ({"clientInfo": {"name": "Grok Build IDE", "version": "3.37.9"}, "env": {"GROK_BUILD_CLI": "1"}}, "cursor", "ide"),
            ({"explicitHost": "Grok Build", "clientInfo": {"name": "Grok Build TUI", "version": "3.37.9"}}, "cursor", "cli"),
            ({"explicitHost": "cursor", "clientInfo": {"name": "Grok Build Agent", "version": "3.37.9"}}, "cursor", "cli"),
            ({"env": {"GROK_BUILD_API_KEY": "xai-key"}}, "universal", "embedded"),
            ({"env": {"CURSOR_API_KEY": "cursor-key"}}, "universal", "embedded"),
            ({"env": {"GROK_BUILD_API_KEY": "xai-key", "VSCODE_PID": "1"}}, "vscode", "ide"),
        ]:
            with self.subTest(hints=hints):
                detected = hosts.detect_host(hints)
                assert_ts(self, "hosts", "detectHost", [hints], detected)
                self.assertEqual(detected["host"], expected_host)
                if expected_host == "universal":
                    self.assertEqual(detected["source"], "fallback")
                resolved_hints = {**hints, "capabilities": APPS}
                resolved = hosts.resolve_host_profile(resolved_hints)
                assert_ts(self, "hosts", "resolveHostProfile", [resolved_hints], resolved)
                self.assertEqual(resolved["host"], expected_host)
                self.assertEqual(resolved["entrypoint"], expected_entrypoint)

        for name in ("grok", "grok-chat", "my-grok-tool", "my-grok-build", "grok-build-proxy", "grokbuilder", "grok-code"):
            with self.subTest(unrelated=name):
                assert_ts(self, "hosts", "isCursorClient", [name], hosts.is_cursor_client(name))
                self.assertFalse(hosts.is_cursor_client(name))
                self.assertIsNone(hosts.normalize_host_id(name))
                detected = hosts.detect_host({"clientInfo": {"name": name}})
                assert_ts(self, "hosts", "detectHost", [{"clientInfo": {"name": name}}], detected)
                self.assertEqual(detected, {"host": "universal", "source": "fallback"})
                with self.assertRaises(ValueError):
                    hosts.detect_host({"explicitHost": name})

        with patch.dict("os.environ", GROK_BUILD_TRACE_ID="ambient-trace", GROK_BUILD_API_KEY="ambient-key"):
            self.assertEqual(hosts.detect_host(), {"host": "universal", "source": "fallback"})

    def test_version_override_and_independent_operation_denials(self):
        override = {**hosts.vscode_profile("ide", "1"), "features": {"embedded": False, "openLink": False}}
        rows = [hosts.vscode_profile("ide"), override]
        client = {"name": "VS Code", "version": "1"}
        for ui in ({}, {"mimeTypes": [APP_MIME_TYPE]}, {"mimeTypes": [APP_MIME_TYPE], "openLinks": True}):
            hints = {"clientInfo": client, "capabilities": {APP_EXTENSION: ui}}
            assert_ts(self, "hosts", "resolveHostProfile", [hints, rows], hosts.resolve_host_profile(hints, rows))
        self.assertEqual(override["features"], {"embedded": False, "openLink": False})

        for denied in (False, None, [], "yes", {"enabled": False}, {"disabled": True}):
            caps = {APP_EXTENSION: {"message": denied, "updateModelContext": {}, "openLinks": denied},
                    "message": True, "updateModelContext": denied}
            features = hosts.resolve_host_profile({"explicitHost": "claude", "capabilities": caps})["features"]
            self.assertTrue(features["embedded"])
            self.assertFalse(any(features[k] for k in ("sendMessage", "updateModelContext", "openLink")))
            caps["extensions"] = {APP_EXTENSION: denied}
            self.assertFalse(any(hosts.resolve_host_profile({"capabilities": caps})["features"].values()))

    def test_deep_link_spelling_and_mime_negotiation(self):
        hints = {"entrypoint": " DEEPLINK ", "explicitHost": "chatgpt", "capabilities": APPS}
        self.assertEqual(hosts.resolve_host_profile(hints), hosts.codex_profile("deepLink", "unknown"))
        for value in ([], ["text/html"], APP_MIME_TYPE, None):
            hints["capabilities"] = {"extensions": {APP_EXTENSION: {"mimeTypes": value}}, APP_EXTENSION: True}
            self.assertFalse(any(hosts.resolve_host_profile(hints)["features"].values()))


class SurfaceMetadata(unittest.TestCase):
    def test_standard_and_host_specific_metadata_bytes(self):
        options = {"resourceUri": URI, "scrollable": False, "prefersBorder": True,
                   "csp": {"resourceDomains": ["https://cdn.example.org"] * 2,
                           "frameDomains": ["http://[::1]:1234"], "connectDomains": ["wss://example.org"]}}
        for adapter, export in [
            (hosts.define_claude_surface_meta, "defineClaudeSurfaceMeta"),
            (hosts.define_cursor_surface_meta, "defineCursorSurfaceMeta"),
            (hosts.define_opencode_surface_meta, "defineOpenCodeSurfaceMeta"),
            (hosts.define_vscode_surface_meta, "defineVSCodeSurfaceMeta"),
            (hosts.define_antigravity_surface_meta, "defineAntigravitySurfaceMeta"),
            (hosts.define_codex_surface_meta, "defineCodexSurfaceMeta"),
        ]:
            assert_ts(self, "hosts", export, [options], adapter(options))

        pane = {"hideFloatingComposer": False, "title": "检查", "type": "aux_pane"}
        ag = {**options, "entrypoints": ["global", pane, "aux_pane", pane], "hideFloatingComposer": True,
              "group": "Tools", "label": "Inspect", "description": "View changes"}
        assert_ts(self, "hosts", "defineAntigravitySurfaceMeta", [ag], hosts.define_antigravity_surface_meta(ag))

        patterns = ["https://*.example.org:*/docs/:id", "http://example.org:8080/files/*"]
        codex = {**options, "entrypoints": ["thread", {"type": "thread"}, "global",
                                           {"type": "global", "greeting": "Hello"},
                                           {"type": "deepLink", "patterns": patterns},
                                           {"type": "file", "extensions": [".stl", ".tar.gz"]}],
                 "allowBlob": True, "widgetAccessible": True,
                 "csp": {**options["csp"], "resourceDomains": ["blob:"]}}
        for legacy in (True, False):
            codex["legacyWidgetMeta"] = legacy
            result = hosts.define_codex_surface_meta(codex)
            assert_ts(self, "hosts", "defineCodexSurfaceMeta", [codex], result)
        patterns.clear()
        self.assertEqual(len(result["openai/ui"]["entrypoints"][3]["patterns"]), 2)

    def test_strict_metadata_is_distinct_from_server_csp_filtering(self):
        with self.assertRaises(TypeError):
            hosts.define_vscode_surface_meta({"resourceUri": "ui://ex\x00ample/"})
        for adapter in (hosts.define_antigravity_surface_meta, hosts.define_codex_surface_meta):
            for extra in ({"resourceUri": "ui://"}, {"prefersBorder": 0}, {"entrypoints": ["cli"]},
                          {"csp": {"typo": []}}, {"csp": {"resourceDomains": ["blob:"]}},
                          {"csp": {"frameDomains": ["https://*.example.org"]}}):
                with self.assertRaises((TypeError, ValueError)):
                    adapter({"resourceUri": URI, **extra})
        with self.assertRaises(TypeError):
            hosts.define_antigravity_surface_meta({"resourceUri": URI, "entrypoints": [
                {"type": "global", "hideFloatingComposer": False}]})
        for entry in ({"type": "thread", "greeting": "Hi"}, {"type": "global", "greeting": None},
                      {"type": "file", "extensions": [".a/b"]}, "deepLink", "file"):
            with self.assertRaises(TypeError):
                hosts.define_codex_surface_meta({"resourceUri": URI, "entrypoints": [entry]})
        for pattern in ("https://localhost/*", "https://127.1", "https://user@example.org/*",
                        "https://a.*.example.org", "https://*.com", "https://example.org:65536"):
            with self.assertRaises(TypeError):
                hosts.define_codex_surface_meta({"resourceUri": URI, "entrypoints": [
                    {"type": "deepLink", "patterns": [pattern]}]})

    def test_navigation_is_app_relative(self):
        url = "/parts/42?tab=info&ref=a%23b"
        message = hosts.build_openai_navigate_notification(url)
        assert_ts(self, "hosts", "buildOpenAiNavigateNotification", [url], message)
        self.assertTrue(hosts.is_openai_navigate_notification(message))
        self.assertFalse(hosts.is_openai_navigate_notification({**message, "id": 0}))
        for url in ("//example.org", "/a#b", "relative", "/a\nb"):
            with self.assertRaises(TypeError):
                hosts.build_openai_navigate_notification(url)
