"""模拟盘专项：免 API Key 跟单、余额公式、重置接口。"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

import api.models  # noqa: F401 注册全部 ORM 表
from api.core.errors import ValidationError
from api.db.base import Base
from api.models.billing import Subscription
from api.models.bot import CopyBot, CopyOrder, PositionSnapshot
from api.models.exchange import ContractSpec
from api.models.signal import SourceSignal, Strategy, Trader
from api.models.user import Identity, User
from api.services.bots.service import BotService
from api.services.copyengine.service import CopyEngine
from api.services.paperbroker.service import PaperBroker, compute_free_balance


def test_compute_free_balance_accounts_leverage_and_realized_pnl() -> None:
    # 起始 10000 + 已实现 50 - (10000/10 + 5000/10) = 8550
    assert compute_free_balance(10_000.0, 50.0, [1_000.0, 500.0]) == 8_550.0
    # 无持仓无盈亏 = 起始资金
    assert compute_free_balance(5_000.0, 0.0, []) == 5_000.0
    # 亏损允许为负，交给下游 InsufficientBalance 拦截
    assert compute_free_balance(1_000.0, -1_500.0, []) == -500.0


def test_ledger_releases_margin_at_entry_price() -> None:
    """盈利平仓不得多释放预算：入场 100、平仓 120，锁定 10 → 释放 10。"""
    async def scenario() -> None:
        from api.services.botledger.service import BotLedgerService

        engine, factory = await _make_factory()
        async with factory() as db:
            user, strategy = await _seed(db)
            bot = CopyBot(
                user_id=user.id, strategy_id=strategy.id, exchange="gate",
                api_key_id=None, amount_mode="fixed", fixed_amount_usdt=100,
                percent=None, leverage=10, margin_mode="isolated",
                max_total_position_usdt=10_000, virtual_locked_usdt=0,
                status="active", paper=True,
            )
            db.add(bot)
            await db.flush()
            ledger = BotLedgerService(db)
            row = await ledger.apply_fill(
                bot=bot, symbol="BTCUSDT", side="long", action="open",
                filled_qty=1, fill_price=100, face=1, leverage=10,
            )
            assert bot.virtual_locked_usdt == 10
            assert row is not None and row.margin_usdt == 10
            await ledger.apply_fill(
                bot=bot, symbol="BTCUSDT", side="long", action="close",
                filled_qty=1, fill_price=120, face=1, leverage=10,
            )
            assert bot.virtual_locked_usdt == 0
            assert row.margin_usdt == 0 and row.status == "closed"
        await engine.dispose()

    asyncio.run(scenario())


def test_funding_allocator_splits_by_notional() -> None:
    """资金费按同一合约下各机器人持仓名义价值占比分摊。"""
    async def scenario() -> None:
        from api.models.user import ApiKey
        from api.services.botledger.service import BotLedgerService
        from api.services.funding.service import FundingAllocator

        engine, factory = await _make_factory()
        async with factory() as db:
            user, strategy = await _seed(db)
            api = ApiKey(
                user_id=user.id, exchange="gate", ciphertext="x",
                nonce="n", tag="t", aad="a", status="active",
            )
            db.add(api)
            await db.flush()
            rows = []
            for qty in (1.0, 3.0):
                bot = CopyBot(
                    user_id=user.id, strategy_id=strategy.id, exchange="gate",
                    api_key_id=api.id, amount_mode="fixed", fixed_amount_usdt=100,
                    percent=None, leverage=10, margin_mode="isolated",
                    max_total_position_usdt=10_000, virtual_locked_usdt=0,
                    status="active", paper=True,
                )
                db.add(bot)
                await db.flush()
                row = await BotLedgerService(db).apply_fill(
                    bot=bot, symbol="BTCUSDT", side="long", action="open",
                    filled_qty=qty, fill_price=100, face=1, leverage=10, fee_usdt=0,
                )
                rows.append(row)
            result = await FundingAllocator(db).allocate(
                api.id, "gate",
                [{"type": "fund", "contract": "BTC_USDT", "change": -4.0, "time": 1}],
            )
            assert result == {"allocated": 2, "skipped": 0}
            assert abs(rows[0].realized_pnl + 1.0) < 1e-9
            assert abs(rows[1].realized_pnl + 3.0) < 1e-9
        await engine.dispose()

    asyncio.run(scenario())


def test_funding_record_normalization_across_exchanges() -> None:
    """各交易所资金费字段统一：Gate 秒级、其余毫秒级，最终都按毫秒比较。"""
    from api.services.funding.service import _normalize_records

    gate = _normalize_records(
        "gate", [{"type": "fund", "contract": "BTC_USDT", "change": -1.0, "time": 1700000000.5}]
    )
    assert gate[0]["contract"] == "BTCUSDT"
    assert gate[0]["time"] == 1700000000500

    binance = _normalize_records(
        "binance", [{"symbol": "BTCUSDT", "amount": -2.0, "time": 1700000000123}]
    )
    assert binance[0]["change"] == -2.0
    assert binance[0]["time"] == 1700000000123

    assert _normalize_records("okx", [{"symbol": "BTCUSDT", "amount": 1.0, "time": None}]) == []


async def _make_factory():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:", poolclass=StaticPool)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    return engine, async_sessionmaker(engine, expire_on_commit=False)


async def _seed(db) -> tuple[User, Strategy]:
    user = User(
        email="paper@example.com", password_hash="x", is_active=True,
        risk_disclosure_accepted=True,
    )
    db.add(user)
    await db.flush()
    db.add(Identity(user_id=user.id, identity_type="normal", locked=False))
    db.add(Subscription(
        user_id=user.id, plan_id="monthly", status="active",
        expires_at=datetime.now(timezone.utc) + timedelta(days=30),
    ))
    trader = Trader(exchange="gate", trader_id="32801", name="leader", followers=1)
    db.add(trader)
    await db.flush()
    strategy = Strategy(
        trader_id=trader.id, source_exchange="gate", display_name="leader",
        style="trend", risk_rating="mid", gray_pct=100, status="listed",
        source="B", follow_enabled=True,
    )
    db.add(strategy)
    await db.flush()
    db.add(ContractSpec(
        exchange="gate", symbol="MSTRXUSDT", face_value_usdt=0.01,
        min_size=1, size_precision=0,
    ))
    await db.commit()
    return user, strategy


def test_paper_bot_follows_without_api_key(monkeypatch) -> None:
    events: list[tuple[int, str, dict]] = []

    async def fake_publish(user_id: int, channel: str, payload: dict) -> None:
        events.append((user_id, channel, payload))

    async def fake_price(symbol: str) -> float:
        return 100.0

    monkeypatch.setattr("api.ws.broker.publish_user_event", fake_publish)
    monkeypatch.setattr("api.services.prices.fetch_futures_price", fake_price)

    async def scenario() -> None:
        engine, factory = await _make_factory()
        async with factory() as db:
            user, strategy = await _seed(db)
            bot = CopyBot(
                user_id=user.id, strategy_id=strategy.id, exchange="gate",
                api_key_id=None,  # ★ 模拟盘免 Key
                amount_mode="fixed", fixed_amount_usdt=100, percent=None,
                leverage=10, margin_mode="isolated", max_total_position_usdt=10_000,
                virtual_locked_usdt=0, status="active", paper=True,
            )
            db.add(bot)
            await db.flush()
            now = datetime.now(timezone.utc)
            signal = SourceSignal(
                exchange="gate", source_trader_id="32801", symbol="MSTRXUSDT",
                side="short", leverage=1, qty=0, percent=None, action="open",
                source_mode="B", opened_at=now, received_at=now,
                dedupe_key="paper-open", dropped=False,
            )
            db.add(signal)
            await db.commit()

            copy_engine = CopyEngine(db)
            copy_engine.risk._hooks.clear()
            orders = await copy_engine.handle_signal(signal)
            assert len(orders) == 1
            assert orders[0].status == "filled"
            assert (orders[0].exchange_order_id or "").startswith("paper-")
            assert [c for _, c, _ in events][:2] == ["signal.new", "bot.order"]
            stored = (
                await db.execute(select(CopyOrder).where(CopyOrder.bot_id == bot.id))
            ).scalars().all()
            assert len(stored) == 1 and stored[0].status == "filled"

        await engine.dispose()

    asyncio.run(scenario())


def test_live_bot_requires_api_key() -> None:
    async def scenario() -> None:
        engine, factory = await _make_factory()
        async with factory() as db:
            user, strategy = await _seed(db)
            with pytest.raises(ValidationError):
                await BotService(db).create(
                    user_id=user.id, strategy_id=strategy.id, exchange="gate",
                    api_key_id=None, amount_mode="percent", percent=20.0,
                    leverage=10, margin_mode="isolated", paper=False,
                )
        await engine.dispose()

    asyncio.run(scenario())


def test_free_balance_uses_start_realized_and_margin() -> None:
    async def scenario() -> None:
        engine, factory = await _make_factory()
        async with factory() as db:
            user, strategy = await _seed(db)
            bot = CopyBot(
                user_id=user.id, strategy_id=strategy.id, exchange="gate",
                api_key_id=None, amount_mode="percent", percent=20.0,
                leverage=10, margin_mode="isolated", max_total_position_usdt=10_000,
                virtual_locked_usdt=0, status="active", paper=True,
                paper_start_balance=5_000,
            )
            db.add(bot)
            await db.flush()
            db.add(PositionSnapshot(
                bot_id=bot.id, symbol="BTCUSDT", side="long", qty=1,
                entry_price=100, mark_price=100, notional_usdt=10_000,
                face_value=1, realized_pnl=0, unrealized_pnl=0, is_open=True,
            ))
            db.add(PositionSnapshot(
                bot_id=bot.id, symbol="ETHUSDT", side="long", qty=0,
                entry_price=100, mark_price=100, notional_usdt=0,
                face_value=1, realized_pnl=200, unrealized_pnl=0, is_open=False,
            ))
            await db.commit()
            # 5000 + 200 - 10000/10 = 4200
            assert await PaperBroker(db).get_free_balance(bot.id) == 4_200.0
        await engine.dispose()

    asyncio.run(scenario())


def test_reset_paper_clears_positions_and_sets_balance() -> None:
    async def scenario() -> None:
        engine, factory = await _make_factory()
        async with factory() as db:
            user, strategy = await _seed(db)
            bot = CopyBot(
                user_id=user.id, strategy_id=strategy.id, exchange="gate",
                api_key_id=None, amount_mode="percent", percent=20.0,
                leverage=10, margin_mode="isolated", max_total_position_usdt=10_000,
                virtual_locked_usdt=300, status="active", paper=True,
                paper_start_balance=10_000,
            )
            db.add(bot)
            await db.flush()
            db.add(PositionSnapshot(
                bot_id=bot.id, symbol="BTCUSDT", side="long", qty=1,
                entry_price=100, mark_price=100, notional_usdt=3_000,
                face_value=1, is_open=True,
            ))
            await db.commit()

            svc = BotService(db)
            result = await svc.reset_paper(user.id, bot.id, 8_000)
            assert result["paper_start_balance"] == 8_000
            assert result["free_balance"] == 8_000
            left = (
                await db.execute(
                    select(PositionSnapshot).where(PositionSnapshot.bot_id == bot.id)
                )
            ).scalars().all()
            assert left == []
            assert bot.virtual_locked_usdt == 0

            # ★ 列表接口向前端暴露模拟盘可用余额
            items = await svc.list(user.id)
            row = next(i for i in items if i["id"] == bot.id)
            assert row["free_balance"] == 8_000.0
            assert row["paper_start_balance"] == 8_000

            # 实盘机器人不可走模拟盘重置
            live = CopyBot(
                user_id=user.id, strategy_id=strategy.id, exchange="gate",
                api_key_id=None, amount_mode="percent", percent=20.0,
                leverage=10, margin_mode="isolated", max_total_position_usdt=10_000,
                virtual_locked_usdt=0, status="active", paper=False,
            )
            db.add(live)
            await db.commit()
            with pytest.raises(ValidationError):
                await svc.reset_paper(user.id, live.id)
        await engine.dispose()

    asyncio.run(scenario())


def test_fee_reconcile_updates_estimated_fee(monkeypatch) -> None:
    """估算 0.5 → 实际 1.0 补扣 0.5；实际取不到则保留估算。"""
    class FakeAdapter:
        async def fetch_order_fee(
            self, symbol, order_id, api_key, api_secret, passphrase=""
        ):
            return {"ord-a": 1.0, "ord-b": None}.get(str(order_id))

    monkeypatch.setattr(
        "api.exchange_clients.registry.get_adapter", lambda exchange: FakeAdapter()
    )
    monkeypatch.setattr("api.exchange_clients.registry.is_mock", lambda exchange: False)
    monkeypatch.setattr(
        "api.services.apikeyvault.service.decrypt_credentials",
        lambda vault, row: ("k", "s", "p"),
    )

    async def scenario() -> None:
        from api.models.bot import BotPosition
        from api.models.user import ApiKey
        from api.workers.tasks_fees import run_reconcile_fees

        engine, factory = await _make_factory()
        async with factory() as db:
            user, strategy = await _seed(db)
            api = ApiKey(
                user_id=user.id, exchange="gate", ciphertext="x",
                nonce="n", tag="t", aad="a", status="active",
            )
            db.add(api)
            await db.flush()
            bot = CopyBot(
                user_id=user.id, strategy_id=strategy.id, exchange="gate",
                api_key_id=api.id, amount_mode="fixed", fixed_amount_usdt=100,
                percent=None, leverage=10, margin_mode="isolated",
                max_total_position_usdt=10_000, virtual_locked_usdt=0,
                status="active", paper=False,
            )
            db.add(bot)
            await db.flush()
            now = datetime.now(timezone.utc)
            for idx, (order_id, fee) in enumerate((("ord-a", 0.5), ("ord-b", 0.5))):
                signal = SourceSignal(
                    exchange="gate", source_trader_id="t", symbol="BTCUSDT",
                    side="long", leverage=10, qty=1, percent=None, action="open",
                    source_mode="B", opened_at=now, received_at=now,
                    dedupe_key=f"fee-{idx}", dropped=False,
                )
                db.add(signal)
                await db.flush()
                db.add(CopyOrder(
                    bot_id=bot.id, signal_id=signal.id, action="open", qty=1,
                    filled_qty=1, avg_price=100, exchange_order_id=order_id,
                    leverage=10, required_margin_usdt=10, status="filled",
                    fee_usdt=fee, fee_estimated=True, created_at=now,
                ))
            db.add(PositionSnapshot(
                bot_id=bot.id, symbol="BTCUSDT", side="long", qty=10,
                entry_price=100, mark_price=100, unrealized_pnl=0,
                realized_pnl=-1.0, face_value=1, notional_usdt=1000, is_open=True,
            ))
            db.add(BotPosition(
                bot_id=bot.id, exchange="gate", symbol="BTCUSDT", side="long",
                qty=10, entry_price=100, margin_usdt=100,
                realized_pnl=-1.0, status="open",
            ))
            await db.commit()

        # 新 session 执行对账，避免与准备数据共用同一 SQLite 连接
        result = await run_reconcile_fees(limit=10, factory=factory)
        assert result == {"updated": 1, "failed": 0, "skipped": 1}

        async with factory() as db:
            orders = (await db.execute(select(CopyOrder).order_by(CopyOrder.id))).scalars().all()
            order_a = next(o for o in orders if o.exchange_order_id == "ord-a")
            order_b = next(o for o in orders if o.exchange_order_id == "ord-b")
            assert order_a.fee_usdt == 1.0 and order_a.fee_estimated is False
            assert order_b.fee_usdt == 0.5 and order_b.fee_estimated is True
            snap = (await db.execute(select(PositionSnapshot))).scalars().one()
            assert abs(snap.realized_pnl + 1.5) < 1e-9
            pos = (await db.execute(select(BotPosition))).scalars().one()
            assert abs(pos.realized_pnl + 1.5) < 1e-9
        await engine.dispose()

    asyncio.run(scenario())
