#!/usr/bin/env python3
"""Deterministic sample validation script for pi-im-channel `scripts` profile."""

import json
import os
import sys
from pathlib import Path


def main() -> int:
    workspace_dir = Path(os.environ.get("PI_IM_WORKSPACE_DIR", os.getcwd())).resolve()
    docs_dir = workspace_dir / "docs"
    faq_file = docs_dir / "faq.md"

    result = {
        "ok": faq_file.is_file(),
        "workspace": workspace_dir.name,
        "hasAgentsMd": (workspace_dir / "AGENTS.md").is_file(),
        "hasFaqMd": faq_file.is_file(),
        "args": sys.argv[1:],
        "message": "sample-qa-project 校验通过" if faq_file.is_file() else "缺少 docs/faq.md",
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
