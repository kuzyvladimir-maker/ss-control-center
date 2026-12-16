#!/usr/bin/env python3
"""Инкрементально дописывает собранный чанк (window.__RES) в raw_amzcommerce.json."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data/adjustments/raw_amzcommerce.json"


def main():
    chunk = json.loads(Path(sys.argv[1]).read_text())
    if not isinstance(chunk, dict):
        sys.exit("chunk is not an object")
    data = json.loads(RAW.read_text()) if RAW.exists() else {}
    before = len(data)
    data.update(chunk)
    tmp = RAW.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    tmp.replace(RAW)
    print("chunk=%d total=%d (+%d)" % (len(chunk), len(data), len(data) - before))


if __name__ == "__main__":
    main()
