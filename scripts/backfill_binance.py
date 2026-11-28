"""手动回补币安已平仓历史与画像。

用法：
  python scripts/backfill_binance.py                 # 全部币安信号源，最多 5 页/源
  python scripts/backfill_binance.py --id=5075281354358777856 --pages=5
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from api.workers.binance_history import _run_backfill  # noqa: E402


async def main() -> int:
    parser = argparse.ArgumentParser(description="币安平仓历史回补")
    parser.add_argument("--id", default="", help="portfolioId；空=全部币安信号源")
    parser.add_argument("--pages", type=int, default=5, help="每源最多回补页数（50 条/页）")
    args = parser.parse_args()
    results = await _run_backfill(trader_id=args.id or None, max_pages=args.pages)
    print(json.dumps(results, ensure_ascii=False, indent=2, default=str))
    return 0 if results else 1


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
