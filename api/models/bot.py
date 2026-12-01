"""CopyBot / CopyOrder / PositionSnapshot 模型（§4.2，G03/G07）。"""
from __future__ import annotations

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String, UniqueConstraint, func
from sqlalchemy.orm import Mapped, mapped_column

from api.db.base import Base, TimestampMixin


class CopyBot(TimestampMixin, Base):
    __tablename__ = "copy_bots"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    strategy_id: Mapped[int] = mapped_column(ForeignKey("strategies.id"))
    exchange: Mapped[str] = mapped_column(String(16))
    # ★ 模拟盘不触达交易所，无需 API Key（实盘由应用层强制要求）
    api_key_id: Mapped[int | None] = mapped_column(ForeignKey("api_keys.id"), nullable=True)
    amount_mode: Mapped[str] = mapped_column(String(16), default="percent")  # fixed / percent / position_ratio
    # ★ 固定模式：每笔名义价值（USDT），所需保证金 = 名义 / 杠杆
    fixed_amount_usdt: Mapped[float | None] = mapped_column(Float, nullable=True)
    percent: Mapped[float | None] = mapped_column(Float, nullable=True)
    leverage: Mapped[int] = mapped_column(Integer, default=10)
    # ★ 杠杆三模式（对齐竞品）：fixed=固定；follow=跟随交易员信号；max=该币种最大杠杆
    leverage_mode: Mapped[str] = mapped_column(String(16), default="fixed", server_default="fixed")
    # ★ 加入时的仓位策略：new_only=仅跟新单；sync_existing=同步当前已开仓位
    sync_on_join: Mapped[str] = mapped_column(String(16), default="new_only", server_default="new_only")
    margin_mode: Mapped[str] = mapped_column(String(16), default="isolated")  # isolated / cross（★ G07）
    max_total_position_usdt: Mapped[float] = mapped_column(Float, default=10_000)
    # ★ 保证金预算：本机器人累计最多占用的保证金（跨信号累计，用完不再开新仓）。
    #   none=不额外限制（仍受账户级 90% 敞口约束）；fixed=固定 USDT；equity_pct=账户权益百分比。
    margin_budget_mode: Mapped[str] = mapped_column(String(16), default="none", server_default="none")
    margin_budget_value: Mapped[float | None] = mapped_column(Float, nullable=True)
    virtual_locked_usdt: Mapped[float] = mapped_column(Float, default=0)
    status: Mapped[str] = mapped_column(String(16), default="active")  # active / paused / stopped
    # ★ M6 T6.2 沙箱：模拟盘不触达真实交易所
    paper: Mapped[bool] = mapped_column(Boolean, default=False)
    # ★ 模拟盘初始资金（USDT），重置接口可改
    paper_start_balance: Mapped[float] = mapped_column(Float, default=10_000.0, server_default="10000")


class CopyOrder(Base):
    """跟单订单（★ G03：action + failure_category 枚举）。"""

    __tablename__ = "copy_orders"

    id: Mapped[int] = mapped_column(primary_key=True)
    bot_id: Mapped[int] = mapped_column(ForeignKey("copy_bots.id"), index=True)
    signal_id: Mapped[int] = mapped_column(ForeignKey("source_signals.id"))
    action: Mapped[str] = mapped_column(String(8))  # open / add / reduce / close
    qty: Mapped[float] = mapped_column(Float)
    # 委托数量与真实成交数量必须分开。IOC 可能部分成交，旧模型只存委托量，
    # 后台会把 399 张全部显示成已成交。
    filled_qty: Mapped[float] = mapped_column(Float, default=0, server_default="0")
    avg_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    # ★ 更优价等待入场：anchor=带单员成交价，target=期望入场价（两者初始相同）；
    #   expires_at=等待截止；wait_reason=等待/取消/合并说明。
    anchor_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    target_price: Mapped[float | None] = mapped_column(Float, nullable=True)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    wait_reason: Mapped[str | None] = mapped_column(String(64), nullable=True)
    exchange_order_id: Mapped[str | None] = mapped_column(String(128), nullable=True)
    client_order_id: Mapped[str | None] = mapped_column(String(32), nullable=True, index=True)
    leverage: Mapped[int] = mapped_column(Integer)
    required_margin_usdt: Mapped[float] = mapped_column(Float)
    status: Mapped[str] = mapped_column(String(16), default="pending")
    failure_category: Mapped[str | None] = mapped_column(String(32), nullable=True)
    # balance / permission / leverage / symbol / min_size / network / price_deviation / slippage / risk / no_position / other
    # ★ 失败原因文本（2026-08-20）：category 只是 11 值枚举，管理员要看具体原因——
    #   ExecResult.reason / 风控规则名 / sizer 校验消息原样落库（截断 255）
    fail_reason: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # ★ 手续费：交易所实际值；fee_estimated=True 表示当时未取到、按 0.05% 估算，
    #   由定时对账任务后续补差。
    fee_usdt: Mapped[float] = mapped_column(Float, default=0, server_default="0")
    fee_estimated: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    latency_ms: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # ★ 落库（下单尝试）时刻：executed_at 仅成交时写入，失败/待定订单此前无任何时间可展示
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False, index=True
    )
    executed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class BotPosition(TimestampMixin, Base):
    """机器人级仓位账本（★ 同一交易所账户被多个机器人共享时，仓位归属的唯一真相）。

    此前平仓直接读取「账户该 symbol 净持仓」并全量 reduce_only，多个机器人跟同一个
    交易员/多个交易员开同一币种时会互相平掉对方仓位。现在每次成交都按
    bot_id + symbol + side 累计，开平仓数量只来自本账本。
    """

    __tablename__ = "bot_positions"
    __table_args__ = (
        UniqueConstraint("bot_id", "symbol", "side", name="uq_bot_positions_bot_symbol_side"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    bot_id: Mapped[int] = mapped_column(ForeignKey("copy_bots.id"), index=True)
    exchange: Mapped[str] = mapped_column(String(16))
    symbol: Mapped[str] = mapped_column(String(32))
    side: Mapped[str] = mapped_column(String(8))  # long / short
    qty: Mapped[float] = mapped_column(Float, default=0.0)
    entry_price: Mapped[float] = mapped_column(Float, default=0.0)
    # ★ 本仓实际占用保证金：开仓按成交价/杠杆累计，平仓按数量比例释放。
    #   不按平仓价重算，也不依赖配置杠杆，避免预算额度随价格或杠杆模式漂移。
    margin_usdt: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")
    realized_pnl: Mapped[float] = mapped_column(Float, default=0.0)
    status: Mapped[str] = mapped_column(String(8), default="open")  # open / closed


class PositionSnapshot(TimestampMixin, Base):
    __tablename__ = "position_snapshots"

    id: Mapped[int] = mapped_column(primary_key=True)
    bot_id: Mapped[int] = mapped_column(ForeignKey("copy_bots.id"), index=True)
    symbol: Mapped[str] = mapped_column(String(32))
    side: Mapped[str] = mapped_column(String(8))
    qty: Mapped[float] = mapped_column(Float)
    entry_price: Mapped[float] = mapped_column(Float)
    mark_price: Mapped[float] = mapped_column(Float)
    unrealized_pnl: Mapped[float] = mapped_column(Float, default=0)
    # ★ 已实现盈亏（2026-08-24）：减仓/平仓时累计，供 snapshot_pnl 聚合。
    #   此前平仓不记录，模拟盘/实盘已实现盈亏恒为 0。
    realized_pnl: Mapped[float] = mapped_column(Float, default=0)
    # ★ 合约面值（2026-08-24）：落库时写入，update_marks 直接读（避免 notional/qty 推导出 face×price）
    face_value: Mapped[float] = mapped_column(Float, default=1.0)
    notional_usdt: Mapped[float] = mapped_column(Float, default=0)
    is_open: Mapped[bool] = mapped_column(Boolean, default=True)
