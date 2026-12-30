"""Headless MCP negotiation, routing, form confirmation and resource delivery."""

from __future__ import annotations

import math
import re
import sys
import time
import uuid
from collections.abc import Callable, Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from secrets import compare_digest
from threading import Lock
from typing import TextIO

from .contracts import (
    APP_EXTENSION, APP_MIME_TYPE, CLIENT_CAPABILITIES, CLIENT_INFO, LEGACY_VERSION,
    MAX_RESOURCE_BYTES, MAX_TOOL_RESULT_BYTES, PROTOCOL_VERSION, ROUTING_PRECEDENCE,
    SERVER_INFO, STATELESS_VERSION, is_bare_origin, is_resource_uri, is_version,
    json_stringify, load_schema,
)


_MCP = load_schema("mcp")["$defs"]
_EXTENSION_ID = re.compile(_MCP["extensions"]["propertyNames"]["pattern"])


class UnsupportedProtocolVersionError(ValueError):
    code = -32022

    def __init__(self, requested: str):
        super().__init__("Unsupported protocol version")
        self.data = {"requested": requested, "supported": [STATELESS_VERSION, LEGACY_VERSION]}


def _implementation(value: object) -> dict:
    if not isinstance(value, dict) or not all(isinstance(value.get(k), str) for k in ("name", "version")):
        raise TypeError("Invalid MCP client information")
    return {"name": value["name"], "version": value["version"]}


def _capabilities(value: object) -> dict:
    if not isinstance(value, dict):
        raise TypeError("Expected MCP client capabilities")
    parsed = deepcopy(value)
    elicitation = parsed.get("elicitation", {})
    if not isinstance(elicitation, dict) or any(
        not isinstance(elicitation.get(mode, {}), dict) for mode in ("form", "url")
    ):
        raise TypeError("Invalid elicitation capability")
    for key in ("extensions", "experimental"):
        settings = parsed.get(key, {})
        if not isinstance(settings, dict):
            raise TypeError(f"Invalid {key} capability")
        for identifier, options in settings.items():
            if key == "extensions" and not _EXTENSION_ID.fullmatch(identifier):
                raise TypeError("Invalid MCP extension identifier")
            if identifier == APP_EXTENSION and options is True:
                # Older proxies advertise UI as a flag, including under extensions.
                settings[identifier] = {}
            elif not isinstance(options, dict):
                raise TypeError(f"Invalid {key} settings")
    return parsed


def create_protocol_resolver() -> Callable[[dict], dict]:
    """Allocate one resolver per legacy session. Stateless requests never inherit it."""
    legacy = None

    def resolve(request: dict) -> dict:
        nonlocal legacy
        if not isinstance(request, dict):
            raise TypeError("Invalid MCP request")
        method = request.get("method")
        params = request.get("params", {})
        if not isinstance(method, str) or not method or not isinstance(params, dict):
            raise TypeError("Invalid MCP request")
        meta = params.get("_meta", {})
        if not isinstance(meta, dict):
            raise TypeError("Invalid MCP request metadata")
        expected = {}
        if method == "tools/call" and "expectedVersion" in meta:
            if not is_version(meta["expectedVersion"]):
                raise TypeError("Invalid expectedVersion")
            expected["expectedVersion"] = meta["expectedVersion"]

        modern = any(key in meta for key in (PROTOCOL_VERSION, CLIENT_CAPABILITIES, CLIENT_INFO))
        if method == "initialize":
            if modern:
                raise TypeError("initialize cannot use per-request negotiation")
            if not isinstance(params.get("protocolVersion"), str) or not params["protocolVersion"]:
                raise TypeError("Missing MCP protocol version")
            legacy = {
                "clientInfo": _implementation(params.get("clientInfo")),
                "capabilities": _capabilities(params.get("capabilities")),
            }
        elif modern or method == "server/discover" or "requestState" in params or "inputResponses" in params:
            version = meta.get(PROTOCOL_VERSION)
            if not isinstance(version, str):
                raise TypeError("Missing per-request MCP protocol version")
            if version != STATELESS_VERSION:
                raise UnsupportedProtocolVersionError(version)
            if not isinstance(params.get("requestState", ""), str):
                raise TypeError("Invalid MCP request state")
            responses = params.get("inputResponses", {})
            if not isinstance(responses, dict) or not all(isinstance(v, dict) for v in responses.values()):
                raise TypeError("Invalid MCP input responses")
            context = {
                "method": method, "protocolVersion": version, **expected,
                "capabilities": _capabilities(meta.get(CLIENT_CAPABILITIES)),
            }
            if CLIENT_INFO in meta:
                context["clientInfo"] = _implementation(meta[CLIENT_INFO])
            for key in ("requestState", "inputResponses"):
                if key in params:
                    context[key] = params[key]
            return context
        if legacy is None:
            raise TypeError("Expected initialize or per-request MCP metadata")
        return {"method": method, "protocolVersion": LEGACY_VERSION, **deepcopy(legacy), **expected}

    return resolve


def handshake_result(context: dict, server: dict) -> dict:
    handshake = context.get("method"), context.get("protocolVersion")
    if handshake == ("initialize", LEGACY_VERSION):
        return {
            "protocolVersion": LEGACY_VERSION, "serverInfo": server["serverInfo"],
            "capabilities": server["capabilities"],
        }
    if handshake == ("server/discover", STATELESS_VERSION):
        return {
            "resultType": "complete", "supportedVersions": [STATELESS_VERSION, LEGACY_VERSION],
            "capabilities": server["capabilities"], "_meta": {SERVER_INFO: server["serverInfo"]},
            "ttlMs": 0, "cacheScope": "private",
        }
    raise TypeError("Expected initialize or server/discover")


def supports_apps(capabilities: dict) -> bool:
    for source in (capabilities.get("extensions"), capabilities.get("experimental"), capabilities):
        if not isinstance(source, dict) or APP_EXTENSION not in source:
            continue
        setting = source[APP_EXTENSION]
        if not isinstance(setting, dict):
            return setting is True
        types = setting.get("mimeTypes")
        return "mimeTypes" not in setting or (isinstance(types, list) and APP_MIME_TYPE in types)
    return False


def resolve_route(signals: dict, routes: Sequence[dict], explicit: str | None = None) -> dict:
    """Host signals select a route. The server must authorize its operations separately."""
    if explicit is not None:
        for route in routes:
            if route["id"] == explicit:
                return route
        raise ValueError("Unknown explicit route")
    for tier in ROUTING_PRECEDENCE:
        if tier == "explicit":
            continue
        best, highest = None, 0
        for route in routes:
            if route["tier"] != tier:
                continue
            if tier == "fallback":
                return route
            try:
                score = route["match"](deepcopy(signals))
                if isinstance(score, (int, float)) and math.isfinite(score) and score > highest:
                    best, highest = route, score
            except Exception:
                # Optional matchers cannot suppress lower-priority routes.
                continue
        if best is not None:
            return best
    raise ValueError("No matching route or fallback")


def define_app_only_tool_meta() -> dict:
    return {"ui": {"visibility": ["app"]}}


def assert_call_tool_result_budget(result: dict) -> dict:
    if len(json_stringify(result).encode("utf-8")) > MAX_TOOL_RESULT_BYTES:
        raise ValueError("CallToolResult exceeds the 1 MiB budget")
    return result


def compile_csp(profile: str, requested: dict) -> dict:
    csp = {}
    for key in ("resourceDomains", "connectDomains", "frameDomains", "baseUriDomains"):
        values = requested.get(key)
        if values is None:
            continue
        if not isinstance(values, list):
            raise TypeError(f"Expected an array for {key}")
        allow_blob = key == "resourceDomains" and profile == "codex"
        csp[key] = list(dict.fromkeys(
            value for value in values if isinstance(value, str) and
            (is_bare_origin(value, wildcard=True) or (allow_blob and value == "blob:"))
        ))
    return csp


@dataclass(frozen=True, slots=True)
class AppSurface:
    name: str
    uri: str
    build: str
    ui_sha256: str
    _html: str = field(repr=False)

    @property
    def resource(self) -> dict:
        return {"name": self.name, "uri": self.uri, "mimeType": APP_MIME_TYPE}

    @property
    def tool_meta(self) -> dict:
        return {"ui": {"resourceUri": self.uri}}

    @property
    def capabilities(self) -> dict:
        return {"resources": {}}

    def read(self, options: dict | None = None) -> dict:
        options = options or {}
        ui = {"csp": compile_csp(options.get("profile", "universal"), options.get("csp", {}))}
        if "prefersBorder" in options:
            ui["prefersBorder"] = options["prefersBorder"]
        result = {}
        if options.get("protocolVersion") == STATELESS_VERSION:
            result.update(resultType="complete", ttlMs=0, cacheScope="private")
        result["contents"] = [{
            "uri": self.uri, "mimeType": APP_MIME_TYPE, "text": self._html, "_meta": {"ui": ui},
        }]
        return result


def define_app_surface(options: dict) -> AppSurface:
    name, uri, snapshot = options.get("name"), options.get("uri"), options["snapshot"]
    if not isinstance(name, str) or not name.strip() or not is_resource_uri(uri):
        raise TypeError("Expected a named ui:// resource")
    html = snapshot["html"]
    if not isinstance(html, str) or not html.strip() or len(html.encode("utf-8")) > MAX_RESOURCE_BYTES:
        raise ValueError("Expected nonempty HTML within the 10 MiB budget")
    return AppSurface(name, uri, snapshot["build"], snapshot["uiSha256"], html)


_stdio_lock = Lock()
_scopes: list[_StdioScope] = []


class _StdioScope:
    def __init__(self, stderr: TextIO | None):
        with _stdio_lock:
            self.stdout, self.stderr = sys.stdout, sys.stderr
            self.protocol = _scopes[0].stdout if _scopes else sys.stdout
            _scopes.append(self)
            sys.stdout = sys.stderr = stderr if stderr is not None else _scopes[0].stderr

    def __enter__(self) -> TextIO:
        return self.protocol

    def __exit__(self, *_exc):
        self()

    def __call__(self) -> None:
        with _stdio_lock:
            if self not in _scopes:
                return
            index = _scopes.index(self)
            _scopes.pop(index)
            if index < len(_scopes):
                # A later scope must restore past one released out of order.
                _scopes[index].stdout, _scopes[index].stderr = self.stdout, self.stderr
            else:
                sys.stdout, sys.stderr = self.stdout, self.stderr


def isolate_stdio(options: dict | None = None) -> _StdioScope:
    """Redirect process-wide diagnostics. Use 'with isolate_stdio() as protocol' for raw JSON-RPC writes."""
    return _StdioScope((options or {}).get("stderr"))


class ConfirmationUnavailableError(RuntimeError):
    pass


def canonicalize_json(value: object) -> str:
    """Sort keys by UTF-16 code unit. Use strings for integers outside JavaScript's safe range."""
    return json_stringify(value, canonical=True)


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


class _MemoryApprovalStore:
    def __init__(self, capacity: int):
        self._capacity = capacity
        self._entries = {}
        self._lock = Lock()

    def issue(self, binding: dict) -> str:
        token = str(uuid.uuid4())
        with self._lock:
            if len(self._entries) >= self._capacity:
                del self._entries[next(iter(self._entries))]
            self._entries[token] = binding.copy()
        return token

    def get(self, token: str) -> dict | None:
        if len(token) != 36 or not token.isascii():
            return None
        with self._lock:
            now, match = _now_ms(), None
            for issued, binding in list(self._entries.items()):
                if binding["expiresAt"] <= now:
                    del self._entries[issued]
                elif compare_digest(issued, token):
                    match = binding.copy()
            return match


def create_memory_approval_store(options: dict | None = None) -> _MemoryApprovalStore:
    capacity = (options or {}).get("maxEntries", 1024)
    if type(capacity) is not int or not 1 <= capacity < 2**53:
        raise ValueError("Invalid maxEntries")
    return _MemoryApprovalStore(capacity)


_approvals = create_memory_approval_store()


def _future(deadline) -> bool:
    return type(deadline) in (float, int) and math.isfinite(deadline) and deadline > _now_ms()


def _decision(answer) -> dict:
    allowed = (
        isinstance(answer, dict) and answer.get("action") == "accept"
        and isinstance(answer.get("content"), dict) and answer["content"].get("confirm") is True
    )
    return {"status": "confirmed" if allowed else "denied", "allowed": allowed}


def confirm_action(context: dict, options: dict) -> dict:
    """Use synchronous callbacks. The application must issue and verify state for this caller
    and operation, enforce replay policy, and recompute any digest from authoritative state.
    """
    mode, message = options.get("mode"), options.get("message")
    if mode not in ("fail-closed", "best-effort"):
        raise TypeError("Explicit confirmation mode required")
    if not isinstance(message, str) or not message.strip():
        raise TypeError("A confirmation message is required")

    def unavailable(cause=None):
        if mode == "fail-closed":
            raise ConfirmationUnavailableError("No usable MCP form confirmation channel") from cause
        return {"status": "unavailable", "allowed": False}

    denied = {"status": "denied", "allowed": False}
    digest, key = options.get("approvalDigest"), options.get("idempotencyKey")
    expires = options.get("expiresAt")
    store = options.get("approvalStore", _approvals)
    if {"approvalDigest", "idempotencyKey", "expiresAt", "input", "approvalStore"}.intersection(options):
        if not isinstance(digest, str) or not digest.strip():
            return denied
        if "idempotencyKey" in options and (not isinstance(key, str) or not key.strip()):
            return denied
        if "expiresAt" in options and not _future(expires):
            return denied
    canonical = canonicalize_json(options["input"]) if "input" in options else None
    channel = context["capabilities"].get("elicitation")
    if not isinstance(channel, dict) or (channel and not isinstance(channel.get("form"), dict)):
        return unavailable()
    schema = _MCP["confirmRequest"]["properties"]["params"]["properties"]["requestedSchema"]["const"]
    request = {
        "method": "elicitation/create",
        "params": {"mode": "form", "message": message, "requestedSchema": deepcopy(schema)},
    }
    if context["protocolVersion"] == LEGACY_VERSION:
        if not callable(options.get("elicit")):
            return unavailable()
        try:
            answer = options["elicit"](request)
        except Exception as exc:
            return unavailable(exc)
        return denied if expires is not None and not _future(expires) else _decision(answer)

    state = options.get("state")
    if (context["protocolVersion"] != STATELESS_VERSION or not isinstance(state, dict)
            or context["method"] not in ("tools/call", "prompts/get", "resources/read")):
        return unavailable()
    if "requestState" in context or "inputResponses" in context:
        token, replies = context.get("requestState"), context.get("inputResponses")
        if not isinstance(token, str) or not token or not isinstance(replies, dict) or "confirm" not in replies:
            return denied
        if digest is not None:
            binding = store.get(token)
            if (not isinstance(binding, dict) or not isinstance(binding.get("approvalDigest"), str)
                    or not compare_digest(binding["approvalDigest"].encode(), digest.encode())
                    or binding.get("idempotencyKey") != key or binding.get("canonicalInput") != canonical
                    or not _future(binding.get("expiresAt"))):
                return denied
            token = binding.get("state")
            if not isinstance(token, str) or not token:
                return denied
            expires = min(binding["expiresAt"], expires or math.inf)
        if state["verify"](token) is not True or (expires is not None and not _future(expires)):
            return denied
        return _decision(replies["confirm"])

    issued = state["issue"]()
    if not isinstance(issued, str) or not issued:
        raise TypeError("Invalid confirmation state")
    if digest is not None:
        binding = {"state": issued, "approvalDigest": digest, "expiresAt": expires or _now_ms() + 300_000}
        if key is not None:
            binding["idempotencyKey"] = key
        if canonical is not None:
            binding["canonicalInput"] = canonical
        issued = store.issue(binding)
        if not isinstance(issued, str) or not issued:
            raise TypeError("Invalid confirmation state")
    return {
        "status": "input_required", "allowed": False,
        "result": {"resultType": "input_required", "inputRequests": {"confirm": request}, "requestState": issued},
    }
