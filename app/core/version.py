"""Application version lookup for desktop and web runtimes."""
from __future__ import annotations

import os
import sys
import time
from functools import lru_cache
from pathlib import Path

_BOOT_ASSET_TOKEN = str(int(time.time()))


@lru_cache
def get_app_version() -> str:
    env_version = os.environ.get('KK_SCANNER_VERSION', '').strip()
    if env_version:
        return env_version

    candidates: list[Path] = []
    bundled = getattr(sys, '_MEIPASS', None)
    if bundled:
        candidates.append(Path(bundled) / 'app_version.txt')
    candidates.append(Path(__file__).resolve().parents[2] / 'build' / 'app_version.txt')

    for candidate in candidates:
        if candidate.is_file():
            value = candidate.read_text(encoding='utf-8').strip()
            if value:
                return value

    return 'dev'


def get_asset_version() -> str:
    version = get_app_version()
    return _BOOT_ASSET_TOKEN if version == 'dev' else version
