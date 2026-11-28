"""币安采集连通性检查（不依赖数据库/Redis）。

用法（容器内或本机已装依赖时）：
  python scripts/check_binance.py --id=5075281354358777856
  python scripts/check_binance.py --id=xxx --mode=direct --orders
"""
from __future__ import annotations

import argparse
import asyncio
import json

from api.services.scraper.adapters.binance import BinanceScraper


async def main() -> int:
    parser = argparse.ArgumentParser(description="币安跟单采集连通性检查")
    parser.add_argument("--id", default="", help="portfolioId（默认取 BINANCE_PROBE_LEADER_ID）")
    parser.add_argument("--mode", default="", help="auto / direct / browser（默认取配置）")
    parser.add_argument("--orders", action="store_true", help="同时拉取最近成交")
    args = parser.parse_args()

    scraper = BinanceScraper(mode=args.mode or None)
    portfolio_id = args.id or scraper.probe_leader_id
    print(f"mode={scraper.mode} proxy={scraper.proxy or 'off'} portfolioId={portfolio_id}")
    try:
        health = await scraper.health()
        print("health:", health)
        positions = await scraper.fetch_positions(portfolio_id)
        print(f"positions={len(positions)}")
        for p in positions:
            print(
                f"  {p.symbol} {p.side} size={p.size} entry={p.entry_price} "
                f"mark={p.mark_price} lev={p.leverage} upnl={p.unrealized_profit}"
            )
        if args.orders:
            orders = await scraper.fetch_orders(portfolio_id)
            print(f"orders={len(orders)}")
            for o in orders[:10]:
                print(
                    f"  {o.order_time} {o.symbol} {o.side}/{o.position_side} "
                    f"qty={o.qty} price={o.price} pnl={o.total_pnl}"
                )
        detail = await scraper.fetch_detail(portfolio_id)
        keys = ["pnl", "roi", "winRate", "aumAmount", "maxDrawdown", "sharpe"]
        print("detail:", json.dumps({k: detail.get(k) for k in keys}, ensure_ascii=False))
        print("detail keys:", sorted(detail.keys()))
        return 0
    finally:
        await scraper.close()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
