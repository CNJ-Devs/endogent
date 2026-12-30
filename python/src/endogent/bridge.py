"""Embed the prebuilt browser client in a trusted application module."""

from pathlib import Path


def load_browser_bridge() -> str:
    package = Path(__file__).resolve().parent
    path = package / "_data/client.js"
    if not path.parent.is_dir() and (package.parents[1] / "build-client.mjs").is_file():
        path = package.parents[1] / "build/client.js"
    if not path.is_file():
        raise FileNotFoundError("Build the browser bridge with npm run build && node python/build-client.mjs")
    return path.read_bytes().decode("utf-8")


def embed_browser_bridge(script: str) -> str:
    """Make the Endogent namespace available to the following inline module code."""
    return load_browser_bridge() + "\n" + script
