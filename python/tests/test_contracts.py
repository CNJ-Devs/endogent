import unittest

from support import assert_ts, fixture
from endogent import contracts, hosts, server


class SharedContracts(unittest.TestCase):
    def test_shared_fixture_and_constant_bytes(self):
        for name in ("host", "mcp", "surface"):
            assert_ts(self, "testing", name + "Fixtures", [], fixture(name))
        for name in ("APP_EXTENSION", "APP_MIME_TYPE", "TASKS_EXTENSION", "LEGACY_VERSION",
                     "STATELESS_VERSION", "PROTOCOL_VERSION", "CLIENT_CAPABILITIES", "CLIENT_INFO",
                     "SERVER_INFO", "MAX_RESOURCE_BYTES", "MAX_TOOL_RESULT_BYTES", "ROUTING_PRECEDENCE"):
            assert_ts(self, "contracts", name, [], getattr(contracts, name))
        changed = fixture("host")
        changed["profiles"].clear()
        self.assertTrue(fixture("host")["profiles"])
        with self.assertRaises(ValueError):
            contracts.load_schema("../host")

    def test_draft_2020_schemas_accept_native_results_and_reject_invalid_controls(self):
        def check(name, valid, invalid):
            args = [contracts.load_schema(name), [*valid, *invalid]]
            assert_ts(self, "contracts", "validate", args, [True] * len(valid) + [False] * len(invalid))

        profiles = {"profiles": hosts.HOST_PROFILES, "precedence": contracts.ROUTING_PRECEDENCE}
        check("host", [fixture("host"), profiles], [{**profiles, "profiles": []},
                                                   {**profiles, "precedence": ["fallback"]}])
        surface = fixture("surface")
        native = [{**case, "expected": server.compile_csp(case["profile"], case["requested"])}
                  for case in surface["cspCases"]]
        check("surface", [surface, {**surface, "cspCases": native}],
              [{**surface, "mimeType": "text/html"}, {**surface, "maxResourceBytes": 0}])

        messages = fixture("mcp")
        resolve = server.create_protocol_resolver()
        options = {"mode": "fail-closed", "message": "Apply?",
                   "state": {"issue": lambda: "round", "verify": lambda _: False}}
        pending = server.confirm_action(resolve(messages["call"]), options)["result"]
        info = messages["initializeResult"]
        handshake = server.handshake_result(resolve(messages["initialize"]), info)
        discovery = server.handshake_result(resolve(messages["discover"]), info)
        check("mcp", [*messages.values(), handshake, discovery, pending, pending["inputRequests"]["confirm"]],
              [{**pending, "requestState": ""}, {**handshake, "capabilities": []},
               {"method": "server/discover", "params": {"_meta": {}}}])
