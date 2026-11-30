# USDT 本位换算 4 步法（M3 T3.4，★ G08 合约级 ContractSpec）
from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_FLOOR, Decimal

from api.core.errors import ValidationError


@dataclass
class Contract:
    """合约规格（★ G08：从 ContractSpec 表按 exchange+symbol 查询）。"""

    exchange: str
    symbol: str
    face_value_usdt: float
    min_size: float
    size_precision: int  # 小数位


@dataclass
class SizeIntent:
    qty: float
    margin_usdt: float
    notional_usdt: float
    min_size_bumped: bool = False  # ★ 向上补足标记


class PositionSizer:
    """USDT 本位换算 4 步法（设计蓝本 §6.4 + 开发计划 §4.3）。"""

    def __init__(self, contract: Contract) -> None:
        self.contract = contract

    def compute(
        self,
        *,
        amount_mode: str,          # fixed / percent
        fixed_amount_usdt: float | None,
        percent: float | None,
        account_free_usdt: float,
        leverage: int,
        price: float | None,       # ★ 当前价（USDT 本位名义价值换算必需）
        max_margin_usdt: float | None = None,  # ★ 机器人剩余保证金预算（累计上限）
        percent_base_usdt: float | None = None,  # ★ 百分比基数（机器人预算；缺省用账户可用余额）
    ) -> SizeIntent:
        """计算下单数量与保证金。

        ★ 2026-08-24 修正：Gate USDT 本位合约的 face_value_usdt 实为 quanto_multiplier
        （每张合约的基础资产数量，如 BTC=0.0001、GUA=10），不是 USDT 名义价值。
        名义价值 = qty × face × price，下单张数 = target / (face × price)。
        此前按 qty = target/face 计算，BTC 放大约 1/price 倍（实测 7.7 万倍）、
        GUA 缩小 price 倍——真实/模拟盘下单量全部失真。

        Step1 fixed 模式 fixed_amount_usdt = 本单名义价值（USDT）
              target_notional = fixed_amount_usdt
              target_margin = target_notional / leverage
              比例模式 target_margin = percent × base
              target_notional = target_margin × leverage
        Step2 face = contract.face_value_usdt（基础资产/张）
        Step3 qty_raw = target / (face × price)
              qty_raw < min_size → qty = min_size（向上补足）
              否则 → floor(qty_raw, decimals=size_precision)（向下取整）
        Step4 margin = qty × face × price / leverage
              margin > free → 拒绝（InsufficientBalance）
        """
        if leverage <= 0:
            raise ValidationError("leverage 必须为正")
        if not price or price <= 0:
            raise ValidationError("无法获取当前行情价，无法换算下单数量")

        # Step1: 计算本单保证金与名义价值。
        # ★ 固定金额是「名义价值」，不是保证金：500 名义 + 10x = 50 保证金。
        #   比例模式仍是保证金比例：预算 2000 × 20% = 400 保证金 → 4000 名义（10x）。
        if amount_mode == "fixed":
            target_notional = fixed_amount_usdt if fixed_amount_usdt is not None else 0.0
            target_margin = target_notional / leverage
        elif amount_mode == "percent":
            # ★ 两层百分比必须区分：
            #   - 有保证金预算：单笔保证金 = 机器人预算 × 开仓比例（如 2000 × 20% = 400）
            #   - 无预算：单笔保证金 = 账户可用余额 × 开仓比例（原行为）
            base = percent_base_usdt if percent_base_usdt and percent_base_usdt > 0 else account_free_usdt
            target_margin = base * (percent or 0) / 100.0
            target_notional = target_margin * leverage
        else:
            raise ValidationError(f"amount_mode 非法: {amount_mode}")
        if target_margin <= 0 or target_notional <= 0:
            raise ValidationError("目标保证金/名义价值必须 > 0")
        # ★ 累计预算：剩余额度不足一单时直接跳过，不缩量开仓（避免仓位比例失真）
        if max_margin_usdt is not None:
            if max_margin_usdt <= 0:
                raise ValidationError("本机器人保证金预算已用完，本次不再开仓")
            if target_margin > max_margin_usdt + 1e-9:
                raise ValidationError(
                    f"剩余预算不足：本单需 {target_margin:.2f} USDT 保证金，"
                    f"仅剩 {max_margin_usdt:.2f} USDT，本单跳过"
                )
        target = target_notional

        # Step2/3: 数量换算（★ G08 合约级参数）
        face = Decimal(str(self.contract.face_value_usdt))
        if face <= 0:
            raise ValidationError("合约面值必须 > 0")
        price_d = Decimal(str(price))
        qty_raw = Decimal(str(target)) / (face * price_d)
        min_size = Decimal(str(self.contract.min_size))

        bumped = False
        if qty_raw < min_size:
            qty = min_size  # 向上补足
            bumped = True
        else:
            precision = Decimal(10) ** -self.contract.size_precision
            qty = qty_raw.quantize(precision, rounding=ROUND_FLOOR)  # 向下取整

        # Step4: 保证金校验（名义 = qty × face × price）
        qty_f = float(qty)
        notional = qty_f * float(face) * price
        margin = notional / leverage
        if margin > account_free_usdt + 1e-9:
            raise InsufficientBalance(
                qty=qty_f,
                margin=margin,
                free=account_free_usdt,
            )
        # 最小下单量向上补足后可能超出预算：此时宁可不下单，也不突破预算
        if max_margin_usdt is not None and margin > max_margin_usdt + 1e-9:
            raise ValidationError(
                f"保证金预算不足：交易所最小下单量需 {margin:.2f} USDT，"
                f"剩余预算 {max_margin_usdt:.2f} USDT"
            )
        return SizeIntent(
            qty=qty_f,
            margin_usdt=margin,
            notional_usdt=notional,
            min_size_bumped=bumped,
        )


class InsufficientBalance(ValidationError):
    """保证金不足。"""

    code = "insufficient_balance"

    def __init__(self, qty: float, margin: float, free: float):
        self.qty = qty
        self.margin = margin
        self.free = free
        super().__init__(f"保证金不足: 需 {margin:.2f} USDT，可用 {free:.2f} USDT")
