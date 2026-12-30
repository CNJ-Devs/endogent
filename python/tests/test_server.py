import io
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from copy import deepcopy
from unittest.mock import patch

from support import assert_ts, fixture
from endogent import server
from endogent.contracts import (
    APP_EXTENSION, APP_MIME_TYPE, CLIENT_CAPABILITIES, CLIENT_INFO, LEGACY_VERSION,
    MAX_TOOL_RESULT_BYTES, PROTOCOL_VERSION, SERVER_INFO, STATELESS_VERSION, json_stringify,
)


class ProtocolTests(unittest.TestCase):
    def setUp(self):
        self.mcp = fixture("mcp")
        self.resolve = server.create_protocol_resolver()

    def test_interleaved_negotiation_and_handshake_results(self):
        requests = [self.mcp[k] for k in ("discover", "initialize", "call", "retry")]
        requests.append({"method": "tools/call", "params": {"_meta": {"expectedVersion": "v1"}}})
        contexts = [self.resolve(req) for req in requests]
        assert_ts(self, "server", "resolveProtocolSequence", [requests], contexts)
        self.assertEqual(contexts[-1]["protocolVersion"], LEGACY_VERSION)
        self.assertEqual(contexts[-1]["expectedVersion"], "v1")
        for context, key in zip(contexts, ("discoverResult", "initializeResult")):
            expected = self.mcp[key]
            info = expected["serverInfo"] if "serverInfo" in expected else expected["_meta"][SERVER_INFO]
            settings = {"serverInfo": info, "capabilities": expected["capabilities"]}
            result = server.handshake_result(context, settings)
            self.assertEqual(result, expected)
            assert_ts(self, "server", "handshakeResult", [context, settings], result)
        with self.assertRaises(TypeError):
            server.handshake_result(contexts[-1], self.mcp["initializeResult"])

    def test_session_isolation_and_counteroffer(self):
        call = {"method": "tools/call"}
        self.resolve(self.mcp["discover"])
        with self.assertRaises(TypeError):
            self.resolve(call)
        init = deepcopy(self.mcp["initialize"])
        init["params"]["protocolVersion"] = "older"
        context = self.resolve(init)
        self.assertEqual(context["protocolVersion"], LEGACY_VERSION)
        init["params"]["capabilities"].clear()
        context["capabilities"].clear()
        self.resolve(self.mcp["call"])
        self.assertEqual(self.resolve(call)["capabilities"], self.mcp["initialize"]["params"]["capabilities"])
        with self.assertRaises(TypeError):
            server.create_protocol_resolver()(call)

    def test_wire_key_order_matches_javascript_array_indices(self):
        context = self.resolve(self.mcp["initialize"])
        caps = {"z": True, "2": "two", "01": False, "1": "one", "4294967295": {}, "0": 1}
        settings = {**self.mcp["initializeResult"], "capabilities": caps}
        assert_ts(self, "server", "handshakeResult", [context, settings], server.handshake_result(context, settings))

    def test_malformed_stateless_requests_never_use_the_legacy_session(self):
        self.resolve(self.mcp["initialize"])
        meta = self.mcp["call"]["params"]["_meta"]
        for params in [
            None, {"_meta": None}, {"_meta": {CLIENT_INFO: {}}}, {"_meta": {CLIENT_CAPABILITIES: {}}},
            {"_meta": {PROTOCOL_VERSION: STATELESS_VERSION}}, {"_meta": {**meta, CLIENT_INFO: None}},
            {"_meta": meta, "requestState": 1}, {"_meta": meta, "inputResponses": {"confirm": True}},
            {"requestState": "token"}, {"inputResponses": {}}, {"_meta": {"expectedVersion": "W/1"}},
        ]:
            with self.subTest(params=params), self.assertRaises(TypeError):
                self.resolve({"method": "tools/call", "params": params})
        with self.assertRaises(server.UnsupportedProtocolVersionError) as caught:
            self.resolve({"method": "tools/call", "params": {"_meta": {PROTOCOL_VERSION: "unknown"}}})
        self.assertEqual(caught.exception.code, -32022)
        self.assertEqual(caught.exception.data, {"requested": "unknown", "supported": [STATELESS_VERSION, LEGACY_VERSION]})

    def test_capability_validation_and_proxy_declarations(self):
        def call(caps):
            meta = {PROTOCOL_VERSION: STATELESS_VERSION, CLIENT_CAPABILITIES: caps}
            return {"method": "tools/call", "params": {"_meta": meta}}

        for caps in [
            {"elicitation": {"form": "yes"}}, {"elicitation": {"url": False}},
            {"extensions": {"a./b": {}}}, {"extensions": {"io.example/tasks": True}},
            {"experimental": {"unknown": None}},
        ]:
            with self.subTest(caps=caps), self.assertRaises(TypeError):
                self.resolve(call(caps))
        requests = [call({field: {APP_EXTENSION: True}}) for field in ("extensions", "experimental")]
        assert_ts(self, "server", "resolveProtocolSequence", [requests], list(map(self.resolve, requests)))
        for setting, supported in [
            (True, True), ({}, True), ({"mimeTypes": [APP_MIME_TYPE]}, True),
            (False, False), ({"mimeTypes": None}, False), ({"mimeTypes": ["text/html"]}, False),
        ]:
            caps = {"extensions": {APP_EXTENSION: setting}, APP_EXTENSION: True}
            self.assertIs(server.supports_apps(caps), supported)
            assert_ts(self, "server", "supportsApps", [caps], supported)


class RoutingAndResources(unittest.TestCase):
    def test_route_precedence_ties_and_isolated_matchers(self):
        signals = {"identity": fixture("host")["profiles"][0], "capabilities": {}}
        static = [
            {"id": "fallback", "tier": "fallback"},
            {"id": "generic", "tier": "capability", "score": 100},
            {"id": "dedicated", "tier": "host", "score": True},
            {"id": "tie", "tier": "host", "score": 1},
        ]
        routes = [{**r, "match": lambda _, r=r: r.get("score")} for r in static]
        for explicit in (None, "generic", "fallback"):
            winner = server.resolve_route(signals, routes, explicit)
            args = [signals, static] + ([explicit] if explicit else [])
            assert_ts(self, "server", "resolveRouteId", args, winner["id"])

        def broken(snapshot):
            snapshot["identity"].clear()
            raise RuntimeError("matcher failed")

        routes.insert(0, {"id": "broken", "tier": "host", "match": broken})
        routes.insert(0, {"id": "invalid", "tier": "host", "match": lambda _: float("inf")})
        self.assertEqual(server.resolve_route(signals, routes)["id"], "dedicated")
        self.assertTrue(signals["identity"])
        with self.assertRaises(ValueError):
            server.resolve_route(signals, routes, "missing")
        with self.assertRaises(ValueError):
            server.resolve_route(signals, [])

    def test_csp_golden_and_unsafe_origins(self):
        for vector in fixture("surface")["cspCases"]:
            args = [vector["profile"], vector["requested"]]
            result = server.compile_csp(*args)
            self.assertEqual(result, vector["expected"])
            assert_ts(self, "server", "compileCsp", args, result)
        permitted = ["http://[::1]:80", "wss://*.example.com:443", "ws://localhost",
                     "https://xn--fa-hia.de", "https://xn--bcher-kva.de"]
        requested = {"connectDomains": permitted + [
            "blob:", "https://x/", "https://user@x", "https://x:65536", "https://x\n",
            "https://256.1.1.1", "https://*.127.0.0.1", "https://bad.123", "https://[::",
            "https://xn--a.com", "https://xn--example.org", "https://xn--bcher-2pa.test",
            "https://x/path/..", "https://*.example..org", "https://bad-.example", "ws://localhost",
        ]}
        result = server.compile_csp("codex", requested)
        self.assertEqual(result, {"connectDomains": permitted})
        assert_ts(self, "server", "compileCsp", ["codex", requested], result)

    def test_tool_budget_counts_escaped_utf8_and_structured_content(self):
        result = {"content": [{"text": '"你好"\n'}], "structuredContent": {"detail": ""}}
        result["structuredContent"]["detail"] = "a" * (MAX_TOOL_RESULT_BYTES - len(json_stringify(result).encode()))
        self.assertIs(server.assert_call_tool_result_budget(result), result)
        result["structuredContent"]["detail"] += "x"
        with self.assertRaises(ValueError):
            server.assert_call_tool_result_budget(result)
        assert_ts(self, "server", "defineAppOnlyToolMeta", [], server.define_app_only_tool_meta())

    def test_protocol_stdout_isolated_across_releases_and_errors(self):
        rpc, diag, outer, inner = (io.StringIO() for _ in range(4))
        with redirect_stdout(rpc), redirect_stderr(diag):
            with server.isolate_stdio({"stderr": outer}) as transport:
                print('{"jsonrpc":"2.0"}', file=transport)
                print("plugin")
                middle = server.isolate_stdio()
                print("default")
                with self.assertRaises(RuntimeError), server.isolate_stdio({"stderr": inner}):
                    middle()
                    middle()
                    print("nested", file=sys.stderr)
                    raise RuntimeError("plugin failed")
                print("resumed")
            self.assertIs(sys.stdout, rpc)
            self.assertIs(sys.stderr, diag)
        self.assertEqual(rpc.getvalue(), '{"jsonrpc":"2.0"}\n')
        self.assertEqual(outer.getvalue(), "plugin\nresumed\n")
        self.assertEqual(inner.getvalue(), "nested\n")
        self.assertEqual(diag.getvalue(), "default\n")


class FormConfirmation(unittest.TestCase):
    def setUp(self):
        vectors = fixture("mcp")
        resolve = server.create_protocol_resolver()
        self.initial, self.retry = resolve(vectors["call"]), resolve(vectors["retry"])
        self.legacy = resolve(vectors["initialize"])
        self.expected = vectors["inputRequired"]
        token = self.expected["requestState"]
        self.options = {
            "mode": "fail-closed", "message": self.expected["inputRequests"]["confirm"]["params"]["message"],
            "state": {"issue": lambda: token, "verify": lambda value: value == token},
        }

    def test_form_vectors_require_affirmative_input_and_verified_state(self):
        result = server.confirm_action(self.initial, self.options)
        self.assertEqual(result, {"status": "input_required", "allowed": False, "result": self.expected})
        self.assertTrue(server.confirm_action(self.retry, self.options)["allowed"])
        for reply in [None, 1, "yes", False, True]:
            answer = {"action": "accept", "content": {"confirm": reply}}
            options = {**self.options, "elicit": lambda request: answer}
            self.assertIs(server.confirm_action(self.legacy, options)["allowed"], reply is True)
            retry = {**self.retry, "inputResponses": {"confirm": answer}}
            self.assertIs(server.confirm_action(retry, self.options)["allowed"], reply is True)
        for retry in [{**self.retry, "requestState": "wrong"}, {**self.retry, "inputResponses": {}}]:
            self.assertFalse(server.confirm_action(retry, self.options)["allowed"])
        with self.assertRaises(server.ConfirmationUnavailableError):
            server.confirm_action(self.legacy, self.options)
        result = server.confirm_action({**self.retry, "capabilities": {}}, {**self.options, "mode": "best-effort"})
        self.assertEqual(result, {"status": "unavailable", "allowed": False})

    def test_opaque_approval_binds_caller_input_and_digest(self):
        pending = {"caller:operation": True}
        options = {
            **self.options, "approvalDigest": "snapshot", "idempotencyKey": "A", "input": {"b": 2, "a": [1]},
            "approvalStore": server.create_memory_approval_store(),
            "state": {"issue": lambda: "caller:operation", "verify": lambda token: pending.pop(token, False)},
        }
        handle = server.confirm_action(self.initial, options)["result"]["requestState"]
        self.assertNotIn(handle, pending)
        retry = {**self.retry, "requestState": handle}
        for change in [{"approvalDigest": "changed"}, {"idempotencyKey": "B"}, {"input": {"a": [1]}}]:
            self.assertFalse(server.confirm_action(retry, {**options, **change})["allowed"])
        reordered = {**options, "input": {"a": [1], "b": 2}}
        self.assertTrue(server.confirm_action(retry, reordered)["allowed"])
        self.assertFalse(server.confirm_action(retry, reordered)["allowed"])

    def test_original_deadline_survives_retry_and_verification(self):
        options = {**self.options, "approvalDigest": "snapshot", "expiresAt": 110}
        with patch.object(server, "_now_ms", return_value=100) as now:
            handle = server.confirm_action(self.initial, options)["result"]["requestState"]
            retry = {**self.retry, "requestState": handle}

            def verify(_):
                now.return_value = 110
                return True

            result = server.confirm_action(retry, {**options, "expiresAt": 500, "state": {"verify": verify}})
            self.assertFalse(result["allowed"])

    def test_canonical_approval_input(self):
        data = {"2": [2.5, None, True, -0.0, 1e-6, 1e-7, 1e20, 1.0, 1e21], "10": {"📝": 0, "\ue000": 1}}
        assert_ts(self, "server", "canonicalizeJson", [data], server.canonicalize_json(data))
        cycle = []
        cycle.append(cycle)
        for bad in (cycle, float("inf"), {1: 2}, {"foo": object()}, {"id": 2**53 + 1}, {"id": -2**53}):
            with self.assertRaises(TypeError):
                server.canonicalize_json(bad)
