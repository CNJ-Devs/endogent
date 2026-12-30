"""Compile portable manifests into virtual files without touching the filesystem."""

import json
import re
from urllib.parse import unquote, urlsplit

from .contracts import is_resource_uri, json_stringify, valid_numeric_host

TARGETS = ("antigravity", "codex", "claude", "cursor", "opencode")
_RESERVED = ("__proto__", "prototype", "constructor")
_CONTROLS = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_TRAVERSAL = re.compile(r"(?:^|[\\/])\.\.(?:[\\/]|$)")
_ROOT = re.compile(r"\${(?:(?:CLAUDE|CODEX|CURSOR|ANTIGRAVITY)_)?PLUGIN_ROOT}")
_ABSOLUTE = re.compile(r"(?:/|[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+\\)")
_ABSENT = object()


def _key_order(key):
    # JS enumerates array-index keys before other keys, even after a lexical sort.
    if re.fullmatch(r"0|[1-9][0-9]{0,9}", key) and int(key) < 2**32 - 1:
        return (0, int(key))
    return (1, key.encode("utf-16-be", "surrogatepass"))


def _snapshot(value, parents=frozenset()):
    if type(value) in (str, bool, int, float, type(None)):
        return value
    if id(value) in parents:
        raise TypeError("Cyclic plugin data")
    parents = parents | {id(value)}
    if type(value) is list:
        return [_snapshot(item, parents) for item in value]
    if type(value) is dict and all(type(key) is str for key in value):
        return {key: _snapshot(value[key], parents) for key in sorted(value, key=_key_order)}
    raise TypeError("Expected plain plugin data")


def _semver(value):
    if not isinstance(value, str):
        return None
    match = re.fullmatch(
        r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
        r"(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?",
        value, re.ASCII | re.IGNORECASE,
    )
    if not match:
        return None
    # Length first keeps arbitrarily large numeric identifiers lossless.
    core = tuple((len(n), n) for n in match.groups()[:3])
    prerelease = []
    if match[4]:
        for part in match[4].split("."):
            if re.fullmatch(r"0\d+", part):
                return None
            prerelease.append((0, len(part), part) if part.isdigit() else (1, part))
    return core, not prerelease, prerelease


def _slug(value):
    return isinstance(value, str) and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", value)


def _server_name(name):
    return (isinstance(name, str) and name.lower() not in _RESERVED
            and re.fullmatch(r"[a-zA-Z0-9][\w-]*(?:\.[\w-]+)*", name, re.ASCII))


def _environment(env):
    return isinstance(env, dict) and all(
        key and not _CONTROLS.search(key) and "=" not in key and key not in _RESERVED
        and isinstance(value, str) and "\0" not in value
        for key, value in env.items()
    )


def _safe_path(path, directory=False):
    if not isinstance(path, str) or _CONTROLS.search(path) or re.search(r"[\\:]", path):
        return False
    path = path.removeprefix("./")
    if directory:
        path = path.removesuffix("/")
    return all(part.strip() not in ("", ".", "..") for part in path.split("/"))


def _command(value):
    return (isinstance(value, str) and value.strip()
            and not _CONTROLS.search(value) and not _TRAVERSAL.search(value))


def _argument(value):
    return (isinstance(value, str) and not _CONTROLS.search(value)
            and not _TRAVERSAL.search(re.sub(r"^--?[\w-]+=", "", value, flags=re.ASCII)))


def _remote_url(url):
    if (not isinstance(url, str) or not re.match(r"https?://[^/?#]", url, re.IGNORECASE)
            or re.search(r"[\s\\\x00-\x1f\x7f]", url)):
        return False
    try:
        parsed = urlsplit(url)
        # urlsplit defers port validation until the property is accessed.
        _ = parsed.port
        if not parsed.hostname:
            return False
        host = unquote(parsed.hostname, errors="strict")
        if ":" in host:
            return parsed.netloc.rsplit("@", 1)[-1].startswith("[") and "%" not in host
        return valid_numeric_host(host) and not re.search(r"[\s\x00-\x1f\x7f#%/<>?@\[\\\]^|]", host)
    except ValueError:
        return False


def _validate_server(name, server):
    if not _server_name(name) or not isinstance(server, dict):
        raise TypeError("Invalid MCP server name or configuration")
    if "url" in server:
        if ({"command", "args", "env"} & server.keys() or not _remote_url(server["url"])
                or server.get("type", "http") not in ("http", "sse", "streamable-http", "remote")):
            raise TypeError("Invalid remote MCP server")
    elif (server.get("type", "stdio") != "stdio" or not _command(server.get("command"))
          or not isinstance(server.get("args", []), list) or not all(map(_argument, server.get("args", [])))
          or not _environment(server.get("env", {}))):
        raise TypeError("Invalid stdio MCP server")


def _select(data, *keys):
    return {key: data[key] for key in keys if key in data}


def _compile_server(server, target):
    if target == "opencode":
        if "url" in server:
            return {"type": "remote", "url": server["url"], "enabled": True}
        local = {"type": "local", "command": [server["command"], *server.get("args", [])], "enabled": True}
        if "env" in server:
            local["environment"] = server["env"]
        return local
    if "url" in server:
        if target == "vscode":
            return {"type": "sse" if server.get("type") == "sse" else "http", "url": server["url"]}
        return _select(server, "type", "url")
    # Codex rejects a stdio transport discriminator in .mcp.json.
    result = _select(server, "command", "args", "env")
    if target == "vscode":
        return {"type": "stdio", **result}
    return result if target == "codex" else {**_select(server, "type"), **result}


def _pretty(value):
    return json_stringify(value, pretty=True) + "\n"


def _toml_string(value):
    if re.search(r"[\ud800-\udfff]", value):
        raise TypeError("Invalid Unicode in TOML string")
    return re.sub(r"[\x7f-\x9f]", lambda match: f"\\u{ord(match[0]):04x}", json_stringify(value))


def _toml_key(value):
    return value if re.fullmatch(r"[\w-]+", value, re.ASCII) else _toml_string(value)


def _codex_toml(name, server):
    table = "mcp_servers." + _toml_key(name)
    lines = [f"[{table}]"]
    if "url" in server:
        lines.append("url = " + _toml_string(server["url"]))
    else:
        lines.append("command = " + _toml_string(server["command"]))
        if "args" in server:
            lines.append("args = [" + ", ".join(map(_toml_string, server["args"])) + "]")
        if "env" in server:
            lines.extend(("", f"[{table}.env]"))
            for key, value in server["env"].items():
                lines.append(f"{_toml_key(key)} = {_toml_string(value)}")
    return "\n".join(lines) + "\n"


def format_standalone_mcp_config(server_name: str, server: dict, target: str) -> dict:
    if target not in (*TARGETS, "generic", "vscode"):
        raise TypeError("Unsupported plugin target")
    server = _snapshot(server)
    _validate_server(server_name, server)
    if target == "codex":
        return {"target": target, "format": "toml", "content": _codex_toml(server_name, server)}
    root = {"opencode": "mcp", "vscode": "servers"}.get(target, "mcpServers")
    content = _pretty({root: {server_name: _compile_server(server, target)}})
    return {"target": target, "format": "json", "content": content}


def _relative(path):
    if not isinstance(path, str):
        raise TypeError("Expected a relative plugin path")
    return path if path.startswith("./") else "./" + path


def _marketplace(name, market):
    if not isinstance(market, dict) or not _slug(market.get("name")):
        raise TypeError("Invalid marketplace name")
    path = market.get("sourcePath", "./")
    if path != "./" and not _safe_path(path, True):
        raise TypeError("Invalid marketplace source path")
    result = {"name": market["name"]}
    if "displayName" in market:
        result["interface"] = _select(market, "displayName")
    result["plugins"] = [{
        "name": name, "source": {"source": "local", "path": _relative(path)},
        "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
        "category": market.get("category", "Productivity"),
    }]
    return result


_COMMON = ("name", "version", "description", "author", "homepage", "repository", "license", "keywords")
_FIELDS = {*_COMMON, "displayName", "logo", "suggestedPrompts", "skillsDir", "commandsDir",
           "rulesDir", "hooks", "interface", "mcpServers", "surfaces"}


def _render(manifest, target, diagnostics, options):
    if target not in TARGETS:
        raise TypeError("Unsupported plugin target")
    servers = {key: _compile_server(item, target) for key, item in manifest["mcpServers"].items()}
    plugin = _select(manifest, *_COMMON)
    files = {}

    def add_path(key, field):
        if field in manifest:
            plugin[key] = _relative(manifest[field])

    hooks = manifest.get("hooks")
    if target == "antigravity":
        plugin.update(_select(manifest, "displayName"))
        add_path("logo", "logo")
        plugin.update(_select(manifest, "suggestedPrompts"))
        if "skillsDir" in manifest:
            plugin["skills"] = [_relative(manifest["skillsDir"])]
        files["plugin.json"] = _pretty(plugin)
        files["mcp_config.json"] = _pretty({"mcpServers": servers})
    elif target == "codex":
        plugin["skills"] = _relative(manifest.get("skillsDir", "skills/"))
        plugin["mcpServers"] = "./.mcp.json"
        if isinstance(hooks, str):
            add_path("hooks", "hooks")
        if "interface" in manifest:
            if not isinstance(manifest["interface"], dict):
                raise TypeError("Expected plugin interface metadata")
            ui = manifest["interface"].copy()
            for key in ("logo", "composerIcon"):
                if key in ui:
                    ui[key] = _relative(ui[key])
            if "screenshots" in ui:
                if not isinstance(ui["screenshots"], list):
                    raise TypeError("Expected a list of screenshot paths")
                ui["screenshots"] = list(map(_relative, ui["screenshots"]))
            plugin["interface"] = ui
        files[".codex-plugin/plugin.json"] = _pretty(plugin)
        files[".mcp.json"] = _pretty({"mcpServers": servers})
        if "marketplace" in options:
            files[".agents/plugins/marketplace.json"] = _pretty(_marketplace(plugin["name"], options["marketplace"]))
    elif target == "claude":
        for key in manifest:
            if key not in _FIELDS:
                raise TypeError(f'Unknown Claude plugin manifest field "{key}"')
        plugin["mcpServers"] = "./.mcp.json"
        add_path("skills", "skillsDir")
        add_path("commands", "commandsDir")
        if hooks is not None:
            plugin["hooks"] = _relative(hooks) if isinstance(hooks, str) else hooks
        files[".claude-plugin/plugin.json"] = _pretty(plugin)
        files[".mcp.json"] = _pretty({"mcpServers": servers})
    elif target == "cursor":
        plugin.update(_select(manifest, "displayName"))
        add_path("logo", "logo")
        add_path("skills", "skillsDir")
        add_path("rules", "rulesDir")
        if isinstance(hooks, str):
            add_path("hooks", "hooks")
        plugin["mcpServers"] = "./mcp.json"
        files[".cursor-plugin/plugin.json"] = _pretty(plugin)
        files["mcp.json"] = _pretty({"mcpServers": servers})
    else:
        files["opencode.json"] = _pretty({"$schema": "https://opencode.ai/config.json", "mcp": servers})
    return {"target": target, "files": files, "diagnostics": [issue.copy() for issue in diagnostics]}


def compile_all_plugin_bundles(manifest: dict, selected=TARGETS, options: dict | None = None) -> list[dict]:
    manifest = _snapshot(manifest)
    options = _snapshot({} if options is None else options)
    if not isinstance(manifest, dict) or not _slug(manifest.get("name")):
        raise TypeError("Expected a lowercase plugin name in kebab-case")
    if not _semver(manifest.get("version")):
        raise TypeError("Expected a strict SemVer plugin version")
    if not isinstance(manifest.get("description"), str) or not manifest["description"].strip():
        raise TypeError("Expected a plugin description")
    servers = manifest.get("mcpServers")
    if not isinstance(servers, dict) or not servers:
        raise TypeError("Expected a non-empty mcpServers map")
    for name, server in servers.items():
        _validate_server(name, server)
    diagnostics = diagnose_plugin_bundle({**options, "manifest": manifest})
    for issue in diagnostics:
        if issue["code"] == "unsafe-path":
            raise TypeError("Unsafe plugin path in " + issue["path"])
    return [_render(manifest, target, diagnostics, options) for target in selected]


def compile_plugin_bundle(manifest: dict, target: str, options: dict | None = None) -> dict:
    return compile_all_plugin_bundles(manifest, [target], options)[0]


def _object(text):
    def reject_constant(value):
        raise ValueError(value)

    try:
        parsed = json.loads(text, parse_constant=reject_constant)
        return parsed if isinstance(parsed, dict) else None
    except (TypeError, ValueError, RecursionError):
        return None


def _launcher(server, open_code):
    if open_code:
        argv = server.get("command")
        if not isinstance(argv, list) or not argv:
            return None, [], server.get("environment", _ABSENT)
        return argv[0], argv[1:], server.get("environment", _ABSENT)
    return server.get("command"), server.get("args", []), server.get("env", _ABSENT)


def _surface_uri(value):
    if (not is_resource_uri(value) or _CONTROLS.search(value)
            or re.search(r"[\s\\]|%(?![0-9a-fA-F]{2})", value)):
        return False
    parsed = urlsplit(value)
    return not parsed.username and not parsed.password


def diagnose_plugin_bundle(options: dict) -> list[dict]:
    manifest = options["manifest"]
    issues = []

    def report(code, path, message, severity="error"):
        issues.append({"code": code, "severity": severity, "path": path, "message": message})

    def check_path(value, path, directory=False):
        if value is not _ABSENT and not _safe_path(value, directory):
            report("unsafe-path", path, "Expected a relative path inside the plugin bundle")

    def assets(data, file=""):
        prefix = file + "#" if file else ""
        for key in ("skillsDir", "rulesDir", "commandsDir", "skills", "rules", "commands"):
            value = data.get(key, _ABSENT)
            if isinstance(value, list):
                for i, item in enumerate(value):
                    check_path(item, f"{prefix}{key}[{i}]", True)
            else:
                check_path(value, prefix + key, True)
        check_path(data.get("logo", _ABSENT), prefix + "logo")
        inline = not file or re.search(r"(?:^|/)\.claude-plugin/plugin\.json$", file)
        if not inline or not isinstance(data.get("hooks"), dict):
            check_path(data.get("hooks", _ABSENT), prefix + "hooks")
        if isinstance(data.get("mcpServers"), str):
            check_path(data["mcpServers"], prefix + "mcpServers")
        ui = data.get("interface")
        if isinstance(ui, dict):
            for key in ("logo", "composerIcon"):
                check_path(ui.get(key, _ABSENT), prefix + "interface." + key)
            if isinstance(ui.get("screenshots"), list):
                for i, item in enumerate(ui["screenshots"]):
                    check_path(item, f"{prefix}interface.screenshots[{i}]")

    def literal(value, path):
        if isinstance(value, str) and _ROOT.search(value):
            report("literal-plugin-root", path, "Resolve the plugin root before installation")

    def executable(command, path):
        if not _command(command):
            report("unsafe-path", path, "Invalid executable path")
        elif not _ABSOLUTE.match(command):
            report("relative-command", path, "Use an absolute executable path for portability",
                   "error" if options.get("requireAbsoluteCommand") else "warning")

    def argument(value, path):
        if not _argument(value):
            report("unsafe-path", path, "Unsafe command argument path")

    assets(manifest)
    version = _semver(manifest.get("version"))
    previous = _semver(options.get("previousVersion"))
    if not version or "previousVersion" in options and (not previous or version <= previous):
        report("stale-version", "version", "Expected strict SemVer and an increase over the previous version")
    for name, server in manifest["mcpServers"].items():
        path = "mcpServers." + name
        if "command" not in server:
            literal(server.get("url"), path + ".url")
            continue
        executable(server["command"], path + ".command")
        literal(server["command"], path + ".command")
        for i, arg in enumerate(server.get("args", [])):
            argument(arg, f"{path}.args[{i}]")
            literal(arg, f"{path}.args[{i}]")
        for key, value in server.get("env", {}).items():
            literal(value, path + ".env." + key)
    for i, surface in enumerate(manifest.get("surfaces", [])):
        if not _surface_uri(surface.get("uri") if isinstance(surface, dict) else surface):
            report("invalid-surface-uri", f"surfaces[{i}]", "Expected a ui:// resource with a host")
    for snapshot in options.get("htmlSnapshots", []):
        from .surface import assert_build

        try:
            assert_build(snapshot["html"], snapshot.get("expectedBuild", manifest["version"]))
        except (TypeError, ValueError):
            report("data-build-mismatch", snapshot["uri"], "Expected a single matching data-build on the HTML root")

    for path, text in options.get("compiledFiles", {}).items():
        check_path(path, path)
        file = path.rsplit("/", 1)[-1]
        if file in ("plugin.json", "marketplace.json"):
            data = _object(text) or {}
            if file == "plugin.json":
                assets(data, path)
            elif isinstance(data.get("plugins"), list):
                for i, entry in enumerate(data["plugins"]):
                    if not isinstance(entry, dict):
                        continue
                    source = entry.get("source", _ABSENT)
                    if isinstance(source, dict):
                        source = source.get("path", _ABSENT)
                    if source != "./":
                        check_path(source, f"{path}#plugins[{i}].source", True)
        elif file in (".mcp.json", "mcp.json", "mcp_config.json", "opencode.json"):
            data = _object(text)
            if data is not None and "\\u" in text and not _ROOT.search(text):
                text = json_stringify(data)
            literal(text, path)
            open_code = file == "opencode.json"
            root = "mcp" if open_code else "mcpServers"
            servers = (data or {}).get(root)
            if not isinstance(servers, dict):
                continue
            for name, server in servers.items():
                if not isinstance(server, dict) or "command" not in server:
                    continue
                field = f"{path}#{root}.{name}"
                source = manifest["mcpServers"].get(name, {})
                command, args, _ = _launcher(server, open_code)
                if command != source.get("command", _ABSENT):
                    executable(command, field + (".command[0]" if open_code else ".command"))
                original = source.get("args", [])
                if isinstance(args, list):
                    for i, arg in enumerate(args):
                        if i >= len(original) or arg != original[i]:
                            argument(arg, field + (f".command[{i+1}]" if open_code else f".args[{i}]"))
    return issues


def verify_plugin_link(expectation: dict) -> dict:
    def fail(reason):
        return {"linked": False, "reasons": [reason]}

    target = expectation["target"]
    if target not in TARGETS:
        return fail("Unsupported plugin target")
    config = _object(expectation["configJson"])
    if config is None:
        return fail("Invalid MCP configuration JSON")
    open_code = target == "opencode"
    servers = config.get("mcp" if open_code else "mcpServers")
    name = expectation["serverName"]
    if not _server_name(name) or not isinstance(servers, dict) or name not in servers:
        return fail("MCP server not found")
    server = servers[name]
    if (not isinstance(server, dict) or "url" in server or
            (server.get("type") != "local" if open_code else server.get("type", "stdio") != "stdio")):
        return fail("Expected a local stdio server")
    if target == "codex" and "type" in server:
        return fail("Unexpected Codex stdio type")
    if server.get("enabled", True) is not True or server.get("disabled", False) is not False:
        return fail("MCP server is not enabled")

    command, args, env = _launcher(server, open_code)
    reasons = []
    if not _command(command):
        reasons.append("Invalid command")
    elif command != expectation["expectedCommand"]:
        reasons.append("Command mismatch")
    if not isinstance(args, list) or not all(map(_argument, args)):
        reasons.append("Invalid command arguments")
    elif "expectedArgs" in expectation and args != expectation["expectedArgs"]:
        reasons.append("Arguments mismatch")
    if env is not _ABSENT and not _environment(env):
        reasons.append("Invalid environment")
    else:
        required = expectation.get("requiredEnv", {})
        for key in required:
            if env is _ABSENT or key not in env:
                reasons.append("Missing environment variable " + key)
            elif isinstance(required, dict) and env[key] != required[key]:
                reasons.append("Environment mismatch for " + key)
    return {"linked": not reasons, "reasons": reasons}
