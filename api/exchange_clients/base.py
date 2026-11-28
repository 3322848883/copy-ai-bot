"""ExchangeAdapter 抽象（决策 B：6 家官方直连，统一接口）。

被 executor（下单）、apikeyvault（绑定校验）、copyengine/tradetracker（对账/同步）调用。
★ 2026-11-28：统一增加 passphrase 可选参数（OKX / Bitget 必须），并补充
   fetch_positions（手动仓位归属 / 立即同步）、get_max_leverage（杠杆跟随最大）、
   fetch_funding_fees（账户资金费流水）三个可选扩展接口。
"""
from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from decimal import ROUND_DOWN, ROUND_UP, Decimal
from typing import Any


def _tick_decimals(tick: Decimal) -> int:
    """tick 的小数位数（'0.01'→2，'1E-5'→5，'1'→0）。"""
    exp = tick.as_tuple().exponent
    return max(0, -exp) if isinstance(exp, int) else 0


def round_price_to_tick(value: float | Decimal, tick: str | float, side: str) -> str:
    """限价按 tick 对齐，方向必须保守：

    - 买入上限向下取整（≤ 保护价），绝不放宽滑点；
    - 卖出下限向上取整（≥ 保护价），避免向下取整把保护价压低。

    旧实现两家都用 floor，卖单会悄悄多容忍最多一个 tick 的滑点。
    """
    tick_dec = Decimal(str(tick))
    raw = Decimal(str(value))
    if tick_dec <= 0:
        return format(raw.normalize(), "f")
    rounding = ROUND_DOWN if str(side).lower() == "buy" else ROUND_UP
    px = (raw / tick_dec).to_integral_value(rounding=rounding) * tick_dec
    return f"{px:.{_tick_decimals(tick_dec)}f}"


def round_price_to_places(value: float | Decimal, places: int, side: str) -> str:
    """按小数位数对齐价格（Bitget 用 pricePlace），同样买向下/卖向上。"""
    places = int(places)
    quantum = Decimal(1).scaleb(-places)
    rounding = ROUND_DOWN if str(side).lower() == "buy" else ROUND_UP
    px = Decimal(str(value)).quantize(quantum, rounding=rounding)
    return f"{px:.{places}f}"


@dataclass
class OrderResult:
    order_id: str
    status: str          # filled / rejected / cancelled
    filled_qty: float
    avg_price: float
    raw: dict[str, Any]


@dataclass
class BalanceItem:
    asset: str
    free: float
    locked: float


@dataclass
class PositionItem:
    """统一持仓结构（fetch_positions 返回，供「立即同步/手动归属」使用）。"""

    symbol: str          # 平台内部符号（BTCUSDT / ETHUSDT）
    side: str            # long / short
    qty: float           # 正数
    entry_price: float = 0.0
    mark_price: float = 0.0
    unrealized_pnl: float = 0.0
    raw: dict[str, Any] = field(default_factory=dict)


class ExchangeAdapter(ABC):
    """交易所官方 API 适配器基类。"""

    exchange: str = ""
    # 绑定 API Key 时是否必须填写 Passphrase（OKX / Bitget）
    requires_passphrase: bool = False

    # ── 连接与权限校验 ──
    @abstractmethod
    async def test_connect(self, api_key: str, api_secret: str, passphrase: str = "") -> bool: ...

    @abstractmethod
    async def fetch_balance(self, api_key: str, api_secret: str, passphrase: str = "") -> list[BalanceItem]: ...

    @abstractmethod
    async def check_permissions(self, api_key: str, api_secret: str, passphrase: str = "") -> dict[str, bool]:
        """返回 {read, trade, withdraw}；withdraw=True 必须拒绝绑定。"""

    # ── 交易 ──
    @abstractmethod
    async def set_leverage(
        self, symbol: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None: ...

    @abstractmethod
    async def set_margin_mode(
        self, symbol: str, mode: str, leverage: int, api_key: str, api_secret: str, passphrase: str = ""
    ) -> None: ...
    # ★ G07：下单前必须调用 set_margin_mode + set_leverage（leverage 用于区分 cross=0/isolated>0）

    @abstractmethod
    async def place_order(
        self,
        *,
        symbol: str,
        side: str,          # buy / sell
        qty: float,
        leverage: int,
        margin_mode: str,
        reduce_only: bool,
        api_key: str,
        api_secret: str,
        price: float | None = None,
        client_order_id: str | None = None,
        passphrase: str = "",
    ) -> OrderResult: ...

    @abstractmethod
    async def fetch_order(
        self,
        order_id: str,
        api_key: str,
        api_secret: str,
        symbol: str | None = None,
        passphrase: str = "",
    ) -> OrderResult | None:
        """symbol 供币安/OKX/Bybit 等「查询必须带合约」的交易所使用。"""

    @abstractmethod
    async def get_position(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> dict[str, Any] | None: ...

    # ── 合约规格（★ G08 回退兜底；正常从 ContractSpec 表读取）──
    @abstractmethod
    async def fetch_contract_spec(self, symbol: str) -> dict[str, Any]:
        """返回 {face_value_usdt, min_size, size_precision}。"""

    # ── 可选扩展（默认空实现，适配器按需覆盖）──
    async def fetch_positions(
        self, api_key: str, api_secret: str, passphrase: str = ""
    ) -> list[PositionItem]:
        """当前账户全部持仓（「立即同步 / 手动仓位归属」使用）。"""
        return []

    async def get_max_leverage(
        self, symbol: str, api_key: str, api_secret: str, passphrase: str = ""
    ) -> int | None:
        """该合约允许的最大杠杆（杠杆模式=该币种最大时使用）；None=未知。"""
        return None

    async def fetch_funding_fees(
        self, api_key: str, api_secret: str, passphrase: str = "", limit: int = 50
    ) -> list[dict[str, Any]]:
        """资金费流水：[{symbol, amount, asset, time}]，未支持返回空列表。"""
        return []
