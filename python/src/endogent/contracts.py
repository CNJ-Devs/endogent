"""Wire constants and the Layer 0 data shared with the TypeScript package."""

import json
import math
import re
import unicodedata
from decimal import Decimal
from ipaddress import IPv6Address
from pathlib import Path
from urllib.parse import SplitResult, urlsplit


_PACKAGE = Path(__file__).resolve().parent
_DATA = _PACKAGE / "_data"
if not _DATA.is_dir() and (_PACKAGE.parents[1] / "build-client.mjs").is_file():
    _DATA = _PACKAGE.parents[2] / "src"


def _load(group: str, name: str, suffix: str) -> dict:
    if name not in ("host", "mcp", "surface"):
        raise ValueError("Unknown Endogent contract")
    return json.loads((_DATA / group / (name + suffix)).read_bytes())


def load_schema(name: str) -> dict:
    return _load("contracts", name, ".schema.json")


def load_fixture(name: str) -> dict:
    return _load("testing", name, ".json")


_MCP = load_schema("mcp")["$defs"]
_SURFACE = load_schema("surface")["properties"]
LEGACY_VERSION = _MCP["initializeResult"]["properties"]["protocolVersion"]["const"]
PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion"
CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
STATELESS_VERSION = _MCP["requestMeta"]["properties"][PROTOCOL_VERSION]["const"]
CLIENT_INFO = "io.modelcontextprotocol/clientInfo"
SERVER_INFO = "io.modelcontextprotocol/serverInfo"
APP_EXTENSION = "io.modelcontextprotocol/ui"
TASKS_EXTENSION = "io.modelcontextprotocol/tasks"
APP_MIME_TYPE = _SURFACE["mimeType"]["const"]
MAX_RESOURCE_BYTES = _SURFACE["maxResourceBytes"]["const"]
MAX_TOOL_RESULT_BYTES = _SURFACE["maxToolResultBytes"]["const"]
ROUTING_PRECEDENCE = tuple(load_schema("host")["properties"]["precedence"]["const"])


def is_version(value: object) -> bool:
    return (isinstance(value, str) and re.fullmatch(r"[!-~]+", value) is not None
            and not re.search(r'[",]', value) and value != "*" and not value.startswith("W/"))


def valid_authority(parsed: SplitResult) -> bool:
    # urlsplit accepts IPvFuture and scoped literals. Browser URLs only accept IPv6 in brackets.
    try:
        _ = parsed.port
        host = parsed.hostname
        if not host or re.search(r"[\x00 <>\\^|]", host):
            return False
        authority = parsed.netloc.rsplit("@", 1)[-1]
        if "[" in authority or "]" in authority:
            if not re.fullmatch(r"\[[a-fA-F0-9:.]+\](?::[0-9]*)?", authority):
                return False
            IPv6Address(host)
        return True
    except ValueError:
        return False


def is_resource_uri(value: object) -> bool:
    if not isinstance(value, str) or not value.startswith("ui://"):
        return False
    try:
        return valid_authority(urlsplit(value))
    except ValueError:
        return False


_ORIGIN = re.compile(
    r"(?:https?|wss?)://(\*\.)?([a-z0-9.-]+|\[[a-f0-9:]+\])(?::([0-9]{1,5}))?", re.I | re.ASCII
)
_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", re.I | re.ASCII)


def is_bare_origin(value: str, *, wildcard: bool = False) -> bool:
    # Validate the raw spelling before a URL parser can strip controls or normalize a path.
    match = _ORIGIN.fullmatch(value)
    if not match:
        return False
    prefix, host, port = match.groups()
    if (prefix and not wildcard) or (port and int(port) > 65535):
        return False
    if host.startswith("["):
        try:
            IPv6Address(host[1:-1])
            return not prefix
        except ValueError:
            return False
    return (all(_LABEL.fullmatch(part) for part in host.split("."))
            and valid_web_host((prefix or "") + host))


def valid_web_host(host: str) -> bool:
    parts = host.lower().removesuffix(".").split(".")
    for part in parts:
        if not part.startswith("xn--"):
            continue
        # The stdlib IDNA 2003 codec would fold valid browser labels such as faß.de to fass.de.
        try:
            label = part[4:].encode("ascii").decode("punycode")
        except UnicodeError:
            return False
        if (not label or unicodedata.normalize("NFKC", label).lower() != label
                or unicodedata.category(label[0]).startswith("M")
                or any(unicodedata.category(c)[0] in "CZ" for c in label)):
            return False
    # Browser URLs with numeric final labels must parse as IPv4, including short forms.
    if not re.fullmatch(r"[0-9]+|0x[0-9a-f]*", parts[-1]):
        return True
    if len(parts) > 4 or not all(re.fullmatch(r"[0-9]+|0x[0-9a-f]*", part) for part in parts):
        return False
    try:
        numbers = [int(part[2:] or "0", 16) if part.startswith("0x")
                   else int(part, 8 if part.startswith("0") else 10) for part in parts]
    except ValueError:
        return False
    return all(0 <= n < 256 for n in numbers[:-1]) and 0 <= numbers[-1] < 256 ** (5 - len(parts))


def _number(value: float) -> str:
    if not math.isfinite(value):
        raise TypeError("Expected a finite JSON number")
    if value == 0:
        return "0"
    # The two runtimes use different exponent thresholds and zero padding.
    if 1e-6 <= abs(value) < 1e21:
        return format(Decimal(repr(value)), "f").removesuffix(".0")
    return repr(value).replace("e-0", "e-")


def array_index(key: str) -> int:
    # Non-index keys share a sentinel so stable sorting preserves insertion order.
    if re.fullmatch(r"0|[1-9][0-9]{0,9}", key) and int(key) < 2**32 - 1:
        return int(key)
    return 2**32 - 1


def json_stringify(value: object, *, pretty: bool = False, canonical: bool = False) -> str:
    """Serialize wire data, using UTF-16 key order for canonical approval input."""
    ancestors = set()

    def encode(item, depth):
        if type(item) is float:
            return _number(item)
        if type(item) is int and abs(item) >= 2**53:
            if canonical:
                raise TypeError("Use strings for approval IDs outside the JavaScript safe integer range")
            return _number(float(item))
        if item is None or type(item) in (str, bool, int):
            return json.dumps(item, ensure_ascii=False)
        if type(item) not in (dict, list, tuple) or id(item) in ancestors or (canonical and type(item) is tuple):
            raise TypeError("Expected acyclic JSON data")
        ancestors.add(id(item))
        if type(item) is dict:
            if not all(type(k) is str for k in item):
                raise TypeError("Expected string JSON keys")
            if canonical:
                keys = sorted(item, key=lambda k: k.encode("utf-16-be", "surrogatepass"))
            else:
                keys = sorted(item, key=array_index)
            sep = ": " if pretty else ":"
            entries = [encode(k, depth) + sep + encode(item[k], depth + 1) for k in keys]
            start, end = "{", "}"
        else:
            entries = [encode(v, depth + 1) for v in item]
            start, end = "[", "]"
        ancestors.remove(id(item))
        if not pretty or not entries:
            return start + ",".join(entries) + end
        line = "\n" + "  " * depth
        indent = line + "  "
        return start + indent + ("," + indent).join(entries) + line + end

    return re.sub(r"[\ud800-\udfff]", lambda m: f"\\u{ord(m[0]):04x}", encode(value, 0))
