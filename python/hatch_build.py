"""Ship canonical inputs in wheels and sdists without tracking generated copies."""

import subprocess
from pathlib import Path

from hatchling.builders.hooks.plugin.interface import BuildHookInterface


class SharedAssets(BuildHookInterface):
    def initialize(self, version, build_data):
        root = Path(self.root)
        if (root / "src/endogent/_data").is_dir():
            # An unpacked sdist already contains the assets and needs no Node toolchain.
            return
        repo = root.parent
        subprocess.run(["node", "python/build-client.mjs"], cwd=repo, check=True)
        prefix = "src/" if self.target_name == "sdist" else ""
        destination = prefix + "endogent/_data/"
        include = build_data["force_include"]
        include[str(repo / "LICENSE")] = prefix + "endogent/LICENSE"
        include[str(root / "build/client.js")] = destination + "client.js"
        for group, pattern in (("contracts", "*.schema.json"), ("testing", "*.json")):
            for source in (repo / "src" / group).glob(pattern):
                include[str(source)] = destination + group + "/" + source.name
