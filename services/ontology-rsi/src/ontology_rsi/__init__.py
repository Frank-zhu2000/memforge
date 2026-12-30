"""MemForge Ontology-RSI sidecar service."""

from __future__ import annotations

import os
import sys
from pathlib import Path


def resolve_repo_root() -> Path:
    env_root = os.environ.get("MEMFORGE_REPO_ROOT")
    if env_root:
        return Path(env_root).resolve()
    candidates = [Path.cwd().resolve(), Path(__file__).resolve()]
    for start in candidates:
        for parent in (start, *start.parents):
            if (parent / "shared" / "contracts" / "domain_pack.schema.json").is_file():
                return parent
    return Path.cwd().resolve()


_REPO_ROOT = resolve_repo_root()
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))
