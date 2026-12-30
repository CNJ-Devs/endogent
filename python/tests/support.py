"""Run the public TypeScript exports on the same inputs as the native runtime."""

import json
import subprocess
import sys
from functools import lru_cache
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python/src"))

from endogent.contracts import json_stringify, load_fixture as fixture


@lru_cache(maxsize=1)
def ensure_build():
    entry = ROOT / "dist/client/index.js"
    if not entry.exists() or any(p.stat().st_mtime > entry.stat().st_mtime
                                 for p in (ROOT / "src").rglob("*") if p.is_file()):
        subprocess.run(["npm", "run", "build"], cwd=ROOT, check=True)


def assert_ts(case, layer, name, args, actual):
    ensure_build()
    reference = subprocess.run(
        ["node", "python/tests/reference.mjs", layer, name], cwd=ROOT,
        input=json.dumps(args, allow_nan=False).encode(), stdout=subprocess.PIPE, check=True,
    )
    case.assertEqual(json_stringify(actual).encode(), reference.stdout, f"{layer}.{name}")
