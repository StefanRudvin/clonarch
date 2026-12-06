#!/usr/bin/env python3
"""Export Clonarch's typed OpenAPI schema without touching live runtime data or starting the server."""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main() -> int:
    parser = argparse.ArgumentParser(description="Export Clonarch OpenAPI JSON schema")
    parser.add_argument("-o", "--output", type=Path, help="Write schema JSON to this path instead of stdout")
    args = parser.parse_args()

    sys.path.insert(0, str(ROOT / "backend" / "src"))
    with tempfile.TemporaryDirectory(prefix="clonarch-openapi-") as tmp_dir:
        os.environ.setdefault("CLONARCH_DATA_DIR", tmp_dir)
        from clonarch.main import app  # noqa: PLC0415

        schema = app.openapi()
        rendered = json.dumps(schema, indent=2, sort_keys=True) + "\n"
        if args.output:
            args.output.write_text(rendered, encoding="utf-8")
        else:
            sys.stdout.write(rendered)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
