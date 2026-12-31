"""Host hints guide routing and presentation. Authorize operations on the server."""

import json
import re
from collections.abc import Callable, Iterable
from functools import partial

from .contracts import APP_EXTENSION, APP_MIME_TYPE, is_bare_origin, is_resource_uri


_ALIASES = {
    "antigravity": r"(?:google)?antigravity(?:ide|cli)?",
    "codex": r"(?:openai)?(?:codex(?:desktop|cli(?:rs)?|vscode)?|chatgpt(?:web|desktop)?)",
    "claude": r"(?:anthropic)?claude(?:ai|code|desktop|cli)?",
    # Cursor rebranded to Grok Build; keep both aliases mapped to canonical "cursor".
    "cursor": r"(?:cursor|grokbuild)(?:ide|cli|tui|agent|vscode)?",
    "opencode": r"opencode(?:ai|ide|cli|desktop)?",
    "vscode": r"(?:vscode|visualstudiocode)(?:insiders|cli)?|githubcopilot(?:chat|cli)?",
    "universal": r"universal",
}
_ENV_HINTS = {
    "antigravity": ("ANTIGRAVITY", "ANTIGRAVITY_CLI"),
    "codex": ("CODEX_THREAD_ID", "CODEX_CLI", "CODEX_SANDBOX"),
    "claude": ("CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"),
    # Match active session signals only; static credentials like GROK_BUILD_API_KEY can exist in unrelated shells.
    "cursor": ("CURSOR_TRACE_ID", "CURSOR_AGENT", "CURSOR_CLI",
               "GROK_BUILD_TRACE_ID", "GROK_BUILD_AGENT", "GROK_BUILD_CLI", "GROK_BUILD_SESSION_ID"),
    "opencode": ("OPENCODE", "OPENCODE_CLI", "OPENCODE_CLIENT"),
    "vscode": ("VSCODE_CLI",),
}


def _client_key(name: str) -> str:
    return re.sub(r"[\s._-]+", "", name.lower())


def is_claude_desktop_agent(name: str) -> bool:
    return re.fullmatch(r"local-agent-mode-\S+", name.strip(), re.I) is not None


def normalize_host_id(name: str) -> str | None:
    if not isinstance(name, str):
        raise TypeError("Expected a host name")
    if is_claude_desktop_agent(name):
        return "claude"
    key = _client_key(name)
    return next((host for host, pattern in _ALIASES.items() if re.fullmatch(pattern, key)), None)


def is_cursor_client(name: str) -> bool:
    return normalize_host_id(name) == "cursor"


def is_opencode_client(name: str) -> bool:
    return normalize_host_id(name) == "opencode"


def is_vscode_client(name: str) -> bool:
    return normalize_host_id(name) == "vscode"


def _environment_host(env: dict) -> str | None:
    for host, keys in _ENV_HINTS.items():
        if any(env.get(key) for key in keys):
            return host
    terminal = normalize_host_id(env.get("TERM_PROGRAM", ""))
    if not terminal and (env.get("VSCODE_PID") or env.get("VSCODE_IPC_HOOK_CLI")):
        return "vscode"
    return terminal


def _capability(caps: dict, key: str) -> dict | None:
    # A current denial must win even when a proxy retained a positive legacy alias.
    for source in (caps.get("extensions"), caps.get("experimental"), caps):
        if isinstance(source, dict) and key in source:
            setting = source[key]
            if setting is True:
                return {}
            return setting if isinstance(setting, dict) else None
    return None


def _enabled(setting: object) -> bool:
    if not isinstance(setting, dict):
        return setting is True
    return setting.get("enabled") is not False and setting.get("disabled") is not True


def supports_claude_channel(capabilities: dict | None = None) -> bool:
    return _enabled(_capability(capabilities or {}, "claude/channel"))


def _app_settings(caps: dict) -> dict | None:
    ui = _capability(caps, APP_EXTENSION)
    if ui is None or not _enabled(ui):
        return None
    if "mimeTypes" in ui and not (isinstance(ui["mimeTypes"], list) and APP_MIME_TYPE in ui["mimeTypes"]):
        return None
    return ui


def detect_host(hints: dict | None = None) -> dict:
    hints = hints or {}
    if "explicitHost" in hints:
        host = normalize_host_id(hints["explicitHost"])
        if not host:
            raise ValueError("Unknown explicit host")
        return {"host": host, "source": "explicit"}
    client = hints.get("clientInfo") or {}
    host = normalize_host_id(client.get("name", "")) or _environment_host(hints.get("env") or {})
    if host:
        return {"host": host, "source": "host"}
    caps = hints.get("capabilities") or {}
    for key, host in (("com.google.antigravity/ui", "antigravity"), ("openai/ui", "codex")):
        if _capability(caps, key) is not None:
            return {"host": host, "source": "capability"}
    if supports_claude_channel(caps):
        return {"host": "claude", "source": "capability"}
    return {"host": "universal", "source": "capability" if _app_settings(caps) is not None else "fallback"}


_FEATURES = ("embedded", "sendMessage", "updateModelContext", "openLink", "respectsVisibility",
             "preservesConversation", "webMcp", "openaiWidget")
_EMBEDDED = {"embedded": True, "openLink": True, "respectsVisibility": True}
_CONVERSATION = {**_EMBEDDED, "sendMessage": True, "updateModelContext": True, "preservesConversation": True}
_WIDGET = {**_EMBEDDED, "webMcp": True, "openaiWidget": True}

# The first entrypoint is the default. Keep resolution independent of mutable public results.
_MATRIX = {
    "antigravity": {"aux_pane": _CONVERSATION, "global": _EMBEDDED, "cli": {}},
    "codex": {"thread": {**_WIDGET, **_CONVERSATION}, "global": _WIDGET,
              "deepLink": _WIDGET, "file": _WIDGET, "cli": {}},
    "claude": {"desktop": _CONVERSATION, "cli": {}},
    "cursor": {"ide": _EMBEDDED, "cli": {}},
    "opencode": {"ide": _EMBEDDED, "cli": {}},
    "vscode": {"ide": _EMBEDDED, "cli": {}},
    "universal": {"embedded": _EMBEDDED, "cli": {}},
}


def _profile(host: str, entrypoint: str, version: str, features: dict) -> dict:
    return {"host": host, "entrypoint": entrypoint, "version": version.strip() or "*",
            "features": {**dict.fromkeys(_FEATURES, False), **features}}


def _builtin(host: str, entrypoint: str, version: str = "*") -> dict:
    return _profile(host, entrypoint, version, _MATRIX[host].get(entrypoint, {}))


antigravity_profile = partial(_builtin, "antigravity")
codex_profile = partial(_builtin, "codex")
claude_profile = partial(_builtin, "claude")
cursor_profile = partial(_builtin, "cursor")
opencode_profile = partial(_builtin, "opencode")
vscode_profile = partial(_builtin, "vscode")
HOST_PROFILES = tuple(_builtin(host, entry) for host, entries in _MATRIX.items() for entry in entries)


def _default_entrypoint(host: str, hints: dict) -> str:
    primary = next(iter(_MATRIX[host]))
    env = hints.get("env") or {}
    client = hints.get("clientInfo") or {}
    for name in (hints.get("explicitHost"), client.get("name"), env.get("TERM_PROGRAM")):
        if not name or normalize_host_id(name) != host:
            continue
        # Claude Desktop appends a server name, which can itself end in 'cli'.
        if is_claude_desktop_agent(name):
            return "desktop"
        key = _client_key(name)
        if key == host:
            continue
        if key.endswith(("cli", "clirs", "tui", "claudecode", "cursoragent", "grokbuildagent")):
            return "cli"
        if key.endswith(("ide", "desktop", "vscode", "chatgpt", "chatgptweb")):
            return primary
    if (env.get(host.upper() + "_CLI")
            or (host == "claude" and (env.get("CLAUDECODE") or env.get("CLAUDE_CODE_ENTRYPOINT") == "cli"))
            or (host == "cursor" and (env.get("CURSOR_AGENT") or env.get("GROK_BUILD_CLI") or env.get("GROK_BUILD_AGENT")))
            or (host == "opencode" and env.get("OPENCODE_CLIENT") == "cli")):
        return "cli"
    return primary


def resolve_host_profile(hints: dict | None = None, version_profiles: Iterable[dict] = ()) -> dict:
    hints = hints or {}
    host = detect_host(hints)["host"]
    client = hints.get("clientInfo") or {}
    client_host = normalize_host_id(client.get("name", ""))
    version = (client.get("version") or "").strip() or "unknown"
    if client_host and client_host != host:
        version = "unknown"
    entry = (hints.get("entrypoint") or "").strip().lower() or _default_entrypoint(host, hints)
    if host == "codex" and entry == "deeplink":
        entry = "deepLink"

    rows = [row for row in version_profiles if row["host"] == host and row["entrypoint"] == entry]
    defaults = next((row["features"] for revision in (version, "*") for row in rows
                     if row["version"] == revision), _MATRIX[host].get(entry))
    caps = hints.get("capabilities") or {}
    ui = _app_settings(caps)
    if (ui is None or entry == "cli" or defaults is None
            or (not defaults.get("embedded") and "mimeTypes" not in ui)):
        return _profile(host, entry, version, {})

    features = {**defaults, "embedded": True}
    for key, signal in (("sendMessage", "message"), ("updateModelContext", "updateModelContext"),
                        ("openLink", "openLinks")):
        settings = [source[signal] for source in (ui, caps) if signal in source]
        if settings:
            features[key] = all(_enabled(setting) for setting in settings)
    return _profile(host, entry, version, features)


def _optional(source: dict, kind: type, *keys: str) -> dict:
    result = {}
    for key in keys:
        if key in source:
            if not isinstance(source[key], kind):
                raise TypeError(f"Invalid {key}")
            result[key] = source[key]
    return result


def _validate_csp(requested: dict, allow_blob: bool) -> dict:
    directives = ("connectDomains", "resourceDomains", "frameDomains", "baseUriDomains")
    if not isinstance(requested, dict) or requested.keys() - set(directives):
        raise TypeError("Expected MCP Apps CSP directives")
    csp = {}
    for key in directives:
        if key not in requested:
            continue
        values = requested[key]
        if not isinstance(values, list):
            raise TypeError(f"Expected an array for {key}")
        for origin in values:
            if allow_blob and key == "resourceDomains" and origin == "blob:":
                continue
            if not isinstance(origin, str) or not is_bare_origin(origin):
                raise TypeError(f"Invalid CSP origin in {key}")
        csp[key] = list(dict.fromkeys(values))
    return csp


def _surface_ui(options: dict, *, allow_blob: bool = False) -> dict:
    if not is_resource_uri(options.get("resourceUri")):
        raise TypeError("Expected a ui:// resource")
    ui = {"resourceUri": options["resourceUri"]}
    if "csp" in options:
        ui["csp"] = _validate_csp(options["csp"], allow_blob)
    ui.update(_optional(options, bool, "scrollable", "prefersBorder"))
    return ui


def _standard_meta(options: dict) -> dict:
    return {"ui": _surface_ui(options)}


define_claude_surface_meta = _standard_meta
define_cursor_surface_meta = _standard_meta
define_opencode_surface_meta = _standard_meta
define_vscode_surface_meta = _standard_meta


def _entrypoints(values: list, normalize: Callable[[dict], dict]) -> list:
    if not isinstance(values, list) or not values:
        raise ValueError("Expected supported surface entrypoints")
    unique = {}
    for value in values:
        entry = {"type": value} if isinstance(value, str) else value
        if not isinstance(entry, dict):
            raise TypeError("Expected a surface entrypoint")
        normalized = normalize(entry)
        if entry.keys() - normalized.keys():
            raise TypeError("Unsupported option for surface entrypoint")
        unique[json.dumps(normalized)] = normalized
    return list(unique.values())


def define_antigravity_surface_meta(options: dict) -> dict:
    composer = _optional(options, bool, "hideFloatingComposer")

    def normalize(entry):
        kind = entry.get("type")
        if kind not in ("aux_pane", "global"):
            raise ValueError("Unsupported Antigravity entrypoint")
        result = {"type": kind, **_optional(entry, str, "title")}
        if kind == "aux_pane":
            result.update(_optional(entry, bool, "hideFloatingComposer") or composer)
        return result

    return {
        "ui": _surface_ui(options),
        "com.google.antigravity/ui": {
            "entrypoints": _entrypoints(options.get("entrypoints", ["aux_pane"]), normalize),
            **_optional(options, str, "label", "description", "group"),
        },
    }


def _deep_link_pattern(value: str) -> bool:
    # URLPattern syntax belongs to the path/query. Only the authority is a domain with an optional wildcard.
    match = re.match(r"https?://(?:\*\.)?([^:/?#]+)(?::(\*|[0-9]+))?(?=[/?#]|$)", value, re.I)
    if not match or re.search(r"[\s\x00-\x1f\x7f]", value):
        return False
    host, port = match.groups()
    try:
        host = host.encode("idna").decode("ascii")
        if port and port != "*" and int(port) > 65535:
            return False
    except (UnicodeError, ValueError):
        return False
    # Numeric suffixes also cover abbreviated IPv4 forms normalized by browser URL parsing.
    numeric = re.fullmatch(r"[0-9]+|0x[0-9a-f]*", host.rsplit(".", 1)[-1], re.I)
    return len(host) <= 253 and "." in host and not numeric and is_bare_origin("https://" + host)


def _file_extension(value: str) -> bool:
    return (value.startswith(".") and not re.search(r"[,*/\\\s\x00-\x1f\x7f]", value)
            and all(value[1:].split(".")))


def _codex_entrypoint(entry: dict) -> dict:
    kind = entry.get("type")
    if kind == "thread":
        return {"type": kind}
    if kind == "global":
        return {"type": kind, **_optional(entry, str, "greeting")}
    if kind == "deepLink":
        key, valid = "patterns", _deep_link_pattern
    elif kind == "file":
        key, valid = "extensions", _file_extension
    else:
        raise ValueError("Unsupported Codex entrypoint")
    items = entry.get(key)
    if not isinstance(items, list) or not items or not all(isinstance(item, str) and valid(item) for item in items):
        raise TypeError(f"Invalid {key}")
    return {"type": kind, key: items.copy()}


def define_codex_surface_meta(options: dict) -> dict:
    legacy = options.get("legacyWidgetMeta", True)
    if not isinstance(legacy, bool):
        raise TypeError("Expected a boolean legacyWidgetMeta")
    ui = _surface_ui(options, allow_blob=options.get("allowBlob") is True)
    entries = _entrypoints(options.get("entrypoints", ["thread"]), _codex_entrypoint)
    meta = {"ui": ui, "openai/ui": {"entrypoints": entries}}
    if legacy:
        csp = ui.get("csp", {})
        widget = {"connect_domains": csp.get("connectDomains", []), "resource_domains": csp.get("resourceDomains", [])}
        if "frameDomains" in csp:
            widget["frame_domains"] = csp["frameDomains"]
        meta["openai/outputTemplate"] = ui["resourceUri"]
        meta["openai/widgetAccessible"] = options.get("widgetAccessible", False)
        meta["openai/widgetCSP"] = widget
    return meta


_NAVIGATE = "openai/notifications/navigate"


def _app_relative(url) -> bool:
    return (isinstance(url, str) and url.startswith("/") and not url.startswith("//")
            and not re.search(r"[#\\\s\x00-\x1f\x7f]", url))


def build_openai_navigate_notification(url: str) -> dict:
    if not _app_relative(url):
        raise TypeError("Expected an app-relative URL without a fragment")
    return {"jsonrpc": "2.0", "method": _NAVIGATE, "params": {"url": url}}


def is_openai_navigate_notification(value) -> bool:
    return (isinstance(value, dict) and value.keys() == {"jsonrpc", "method", "params"}
            and value["jsonrpc"] == "2.0" and value["method"] == _NAVIGATE
            and isinstance(value["params"], dict) and _app_relative(value["params"].get("url")))
