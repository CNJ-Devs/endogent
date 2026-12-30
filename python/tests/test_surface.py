import hashlib
import subprocess
import sys
import unittest
from unittest.mock import Mock

from support import ROOT, assert_ts, ensure_build
from endogent.bridge import embed_browser_bridge, load_browser_bridge
from endogent.contracts import MAX_RESOURCE_BYTES, STATELESS_VERSION
from endogent.surface import define_app_surface, snapshot_app_html


class SurfaceTests(unittest.TestCase):
    def test_prebuilt_snapshot_is_read_once_and_detached_from_the_resource(self):
        html = "\ufeff<!-- license -->\n<!doctype html><HTML data-build = '2'>你好</HTML>"
        loader = Mock(return_value=html)
        snapshot = snapshot_app_html({"build": "2", "html": loader})
        self.assertEqual(snapshot["uiSha256"], hashlib.sha256(html.encode()).hexdigest())
        self.assertEqual(snapshot["bytes"], len(html.encode()))
        assert_ts(self, "surface", "snapshotAppHtml", [{"build": "2", "html": html}], snapshot)
        registration = {"name": "Example", "uri": "ui://app/view", "snapshot": snapshot}
        surface = define_app_surface(registration)
        for options in [{}, {"protocolVersion": STATELESS_VERSION, "prefersBorder": False,
                             "profile": "codex", "csp": {"resourceDomains": ["blob:"]}}]:
            descriptor = {"resource": surface.resource, "toolMeta": surface.tool_meta,
                          "capabilities": surface.capabilities, "build": surface.build,
                          "uiSha256": surface.ui_sha256, "result": surface.read(options)}
            assert_ts(self, "server", "readSurface", [registration, options], descriptor)
        snapshot["html"] = "changed"
        surface.read()["contents"][0].clear()
        self.assertEqual(surface.read()["contents"][0]["text"], html)
        loader.assert_called_once_with()
        for invalid in ("ui://", "ui://[v1.test]", "ui://[::1%25foo]", "ui://ex\x00ample/"):
            with self.assertRaises(TypeError):
                define_app_surface({**registration, "uri": invalid})

    def test_inline_escaping_happens_before_budget_and_hashing(self):
        source = {"build": "r1", "body": "<main>📚</main>", "script": 'const x = "</ScRiPt></style>";',
                  "style": 'p::after { content: "</STYLE></script>"; }'}
        snapshot = snapshot_app_html(source)
        assert_ts(self, "surface", "snapshotAppHtml", [source], snapshot)
        self.assertEqual(snapshot["html"].lower().count("</script"), 1)
        start = "<html data-build=r1>☕"
        exact = start + "a" * (MAX_RESOURCE_BYTES - len(start.encode()))
        self.assertEqual(snapshot_app_html({"build": "r1", "html": exact})["bytes"], MAX_RESOURCE_BYTES)
        with self.assertRaises(ValueError):
            snapshot_app_html({"build": "r1", "html": exact + "x"})

    def test_only_a_single_root_marker_counts(self):
        for html in ["<html>", "<html data-build=old>", "<html data-build=r1 data-build=r1>",
                     "<html title=' data-build=r1'>", "<!-- <html data-build=r1> --><body>",
                     "<script>'<html data-build=r1>'</script>", "<html data-build=r1 /",
                     "<!-- x -->" * 1000 + "<body>"]:
            with self.assertRaises(TypeError):
                snapshot_app_html({"build": "r1", "html": html})
        with self.assertRaises(TypeError):
            snapshot_app_html({"build": '"><script>', "script": ""})

    def test_server_import_does_not_load_rendering_or_bridge(self):
        subprocess.run([sys.executable, "-S", "-c",
                        "import sys, endogent.server\n"
                        "assert not {'endogent.surface', 'endogent.bridge'}.intersection(sys.modules)"],
                       cwd=ROOT / "python/src", check=True)


class BrowserBridge(unittest.TestCase):
    def test_embedded_client_is_self_contained_and_runs_the_public_transport(self):
        ensure_build()
        subprocess.run(["node", "python/build-client.mjs"], cwd=ROOT, check=True)
        bundle = (ROOT / "python/build/client.js").read_bytes()
        self.assertEqual(load_browser_bridge().encode(), bundle)
        application = """
const client = Endogent.createEndogentClient({
  transport: "loopback", baseUrl: "http://localhost:8080", workspaceId: "sample",
  fetch: async (url, options) => ({ status: 200, json: async () => ({url, options}) }),
});
const result = await client.callTool("read", { page: 2 }, { expectedVersion: "v1" });
process.stdout.write(JSON.stringify({ exports: Object.keys(Endogent).sort(), result }));
client.close();
"""
        source = {"build": "r1", "script": embed_browser_bridge(application)}
        snapshot = snapshot_app_html(source)
        assert_ts(self, "surface", "snapshotAppHtml", [source], snapshot)
        script = snapshot["html"].split('<script type="module">', 1)[1].split("</script>", 1)[0]
        self.assertTrue(script.encode().startswith(bundle))

        def execute(module):
            return subprocess.run(["node", "--input-type=module"], cwd=ROOT, input=module.encode(),
                                  stdout=subprocess.PIPE, check=True).stdout

        reference = execute('import * as Endogent from "endogent/client";\n' + application)
        self.assertEqual(execute(script), reference)
        self.assertIn(b'"If-Match"', reference)
