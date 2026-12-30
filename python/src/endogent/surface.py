"""Capture trusted HTML at startup, before a release directory can disappear."""

import re
from hashlib import sha256

from .contracts import MAX_RESOURCE_BYTES
from .server import define_app_surface


# ECMAScript whitespace includes U+FEFF. Match the original text so the BOM remains in the digest.
_PROLOG = re.compile(r"[\s\ufeff]*(?:<!--.*?-->|<!doctype[\s\ufeff]+html[\s\ufeff]*>)", re.I | re.S)
_ROOT = re.compile(r"[\s\ufeff]*<html(?=[\s\ufeff>])", re.I)
_ATTRIBUTE = re.compile(r"""[\s\ufeff]+([^\s\ufeff"'<>=/]+)(?:[\s\ufeff]*=[\s\ufeff]*(?:"([^"]*)"|'([^']*)'|([^\s\ufeff"'<>=`]+)))?""")
_END = re.compile(r"[\s\ufeff]*>")


def _validate_build(build: str) -> None:
    if not isinstance(build, str) or not build or re.search(r"""[\s\ufeff"'&<>]""", build):
        raise TypeError("Invalid data-build value")


def assert_build(html: str, build: str) -> None:
    # Ignore markers inside comments, quoted attributes and script text.
    _validate_build(build)
    offset = 0
    while match := _PROLOG.match(html, offset):
        offset = match.end()
    root = _ROOT.match(html, offset)
    if not root:
        raise TypeError("Expected an HTML root with data-build")
    offset, found = root.end(), False
    while attribute := _ATTRIBUTE.match(html, offset):
        offset = attribute.end()
        if attribute[1].lower() == "data-build":
            if found or build not in attribute.groups()[1:]:
                raise TypeError("Mismatched data-build")
            found = True
    if not found or not _END.match(html, offset):
        raise TypeError("Missing or malformed data-build")


def _escape_inline(text: str) -> str:
    return re.sub(r"</(script|style)", r"<\\/\1", text, flags=re.I)


def snapshot_app_html(source: dict) -> dict:
    """Accept trusted markup or raw JS/CSS. Inline escaping does not sanitize user input."""
    build = source["build"]
    _validate_build(build)
    if "html" in source:
        html = source["html"]
        if callable(html):
            html = html()
    else:
        style = _escape_inline(source.get("style", ""))
        script = _escape_inline(source["script"])
        html = (f'<!doctype html><html data-build="{build}"><head><meta charset="utf-8">'
                f'<style>{style}</style></head><body>{source.get("body", "")}'
                f'<script type="module">{script}</script></body></html>')
    if not isinstance(html, str):
        raise TypeError("Expected HTML text")
    data = html.encode("utf-8")
    if not 0 < len(data) <= MAX_RESOURCE_BYTES:
        raise ValueError("Expected HTML within the 10 MiB budget")
    assert_build(html, build)
    return {"html": html, "build": build, "bytes": len(data), "uiSha256": sha256(data).hexdigest()}
