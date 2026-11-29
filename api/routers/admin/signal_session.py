# 模式2 信号源·Gate 登录会话路由（后台管理「登录 Gate」）
from __future__ import annotations

import asyncio
import re
from typing import Any

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel

from api.core.config import get_settings
from api.core.errors import AuthError
from api.deps import get_current_admin
from api.services.signal_session.service import get_signal_session

router = APIRouter(prefix="/signal-session", tags=["signal-session"])


class LoginEvent(BaseModel):
    type: str
    x: float | None = None
    y: float | None = None
    button: str | None = None
    key: str | None = None
    text: str | None = None
    deltaX: float | None = None
    deltaY: float | None = None
    url: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return self.model_dump(exclude_none=True)


@router.get("/status")
async def session_status(_: Any = Depends(get_current_admin)) -> dict:
    """模式2 信号源会话状态（idle/launching/active/logged_in + 跟单数）。"""
    settings = get_settings()
    if not settings.signal_session_enabled:
        return {"enabled": False, "message": "signal_session 功能未启用（config: signal_session_enabled）"}
    st = get_signal_session().status()
    return {"enabled": True, **st.__dict__}


@router.post("/start")
async def session_start(force: bool = False, _: Any = Depends(get_current_admin)) -> dict:
    """启动持久化浏览器并打开 Gate 登录/跟单页（后台远程操作起点）。

    ★ 管理员点击「开始登录/重新拉起」必须真正拉起浏览器（force_launch=True），
      否则登录标记存在时直接短路返回 logged_in——远程视图无法打开、无法操作
      Gate 页面完成跟单（登录界面卡死根因）。force 参数保留兜底用途。
    """
    settings = get_settings()
    if not settings.signal_session_enabled:
        raise AuthError("signal_session 功能未启用")
    # ★ 独占标志：admin 远程操作期间 worker 不得拉起浏览器争抢 user_data_dir
    get_signal_session().acquire_admin_hold()
    svc = get_signal_session()
    st = await svc.start_login(force_launch=True)
    # ★ 锁窗口重试：worker 侧浏览器可能正持有 user_data_dir（ProcessSingleton 锁，
    #   TargetClosedError）；设 hold 后 worker 60s 轮询周期结束会释放，等待重试。
    if st.state != "logged_in" and st.state != "active":
        for _ in range(3):
            await asyncio.sleep(10)
            st = await svc.start_login(force_launch=True)
            if st.state in ("logged_in", "active"):
                break
    # ★ enabled 必须随响应返回：前端以 status.enabled 控制核心 UI 渲染，缺省会误判为"功能未启用"整块塌陷
    return {"enabled": True, **st.__dict__}


@router.get("/screenshot")
async def session_screenshot(_: Any = Depends(get_current_admin)) -> Response:
    """返回当前远程浏览器页面 PNG（前端轮询显示，坐标按 1440x900 换算）。

    ★ 截图轮询同时作为独占标志的心跳续期：admin 长时间操作浏览器期间
      worker 不会因 TTL 过期而拉起浏览器争抢 user_data_dir。
    """
    get_signal_session().refresh_admin_hold()
    png = await get_signal_session().screenshot()
    if png is None:
        return Response(status_code=204)
    return Response(content=png, media_type="image/png")


@router.post("/event")
async def session_event(body: LoginEvent, _: Any = Depends(get_current_admin)) -> dict:
    """把后台界面捕获的输入转发到远程浏览器（click/type/press/wheel/navigate...）。"""
    await get_signal_session().dispatch_event(body.to_dict())
    return {"ok": True}


@router.post("/complete")
async def session_complete(_: Any = Depends(get_current_admin)) -> dict:
    """用户完成登录后校验会话有效性并持久化。"""
    settings = get_settings()
    if not settings.signal_session_enabled:
        raise AuthError("signal_session 功能未启用")
    st = await get_signal_session().complete_login()
    # ★ 完全自动：登录后立即把「我账户跟单的交易员」同步为策略广场展示项
    if st.logged_in:
        try:
            from api.workers.tasks_signal import sync_followed_leaders

            await sync_followed_leaders()
        except Exception as exc:  # noqa: BLE001 同步失败不阻断登录确认
            import logging

            logging.getLogger("signal-saas.admin.signal_session").warning(
                "登录后同步已跟单交易员失败: %s", exc
            )
    return {"enabled": True, **st.__dict__}


@router.post("/close")
async def session_close(_: Any = Depends(get_current_admin)) -> dict:
    """关闭浏览器（保留 user_data_dir 登录态，供信号源复用）。"""
    await get_signal_session().close()
    # ★ 释放独占标志：worker 可恢复 signal_session 采集
    get_signal_session().release_admin_hold()
    return {"ok": True}


@router.get("/search")
async def search_leaders(
    keyword: str,
    page: int = 1,
    page_size: int = 20,
    exchange: str = "gate",
    _: Any = Depends(get_current_admin),
) -> dict:
    """★ 搜索跟单交易员（只展示，不跟单）：按昵称/ID 查画像。

    - exchange=binance：官方公开接口（榜单 query-list / chart-data），无需登录
      · 昵称 → 榜单多页扫描模糊匹配（覆盖榜单前列数百名）
      · 纯数字 → 按 portfolioId 精确校验并返回指标
    - 其余（默认 gate）：复用已登录的持久化浏览会话调 Gate 接口
      · keyword 为昵称 → /apiw/v2/copy/leader/search 模糊匹配
      · keyword 为纯数字 ID → /api/copytrade/copy_trading/trader/detail/{id} 精确查
    """
    if (exchange or "").strip().lower() == "binance":
        return await _search_binance_leaders(keyword, page, page_size)
    if (exchange or "").strip().lower() == "okx":
        return await _search_okx_leaders(keyword, page, page_size)
    settings = get_settings()
    if not settings.signal_session_enabled:
        return {"ok": False, "message": "signal_session 功能未启用", "items": []}
    from api.services.scraper.adapters.gate import GateScraper

    svc = get_signal_session()
    # ★ 远程操作期间（hold 有效）浏览器归 admin 会话所有，搜完不关；
    #   否则搜索会临时拉起浏览器，用完必须关闭——否则常驻占住 user_data_dir，
    #   worker 的定时自动同步（600s 周期）将永远拉不起来（ProcessSingleton 锁）。
    held = svc.admin_hold_active()
    scraper = GateScraper(headless=False, mock=False)
    # ★ 复用持久化登录会话的 fetch，避免每次搜索新建浏览器争抢同一 user_data_dir
    fetcher = svc.fetch_api
    kw = keyword.strip()
    try:
        if kw.isdigit():
            # ★ 按 ID 精确查兜底
            item = await scraper.get_leader_by_id(kw, fetcher=fetcher)
            if item is None:
                return {"ok": False, "message": "按 ID 查询失败或未登录（请先在「登录 Gate」页完成登录）", "items": []}
            return {"ok": True, "keyword": kw, "items": [item], "page": 1, "page_size": 1,
                    "source": "detail"}
        items = await scraper.search_leaders(kw, page, min(page_size, 50), fetcher=fetcher)
    finally:
        if not held:
            try:
                await svc.close()
            except Exception:  # noqa: BLE001
                pass
    if items is None:
        return {"ok": False, "message": "搜索接口失败或未登录（请先在「登录 Gate」页完成登录）", "items": []}
    return {"ok": True, "keyword": kw, "items": items, "page": page, "page_size": page_size,
            "source": "search"}


# ── 币安公开搜索（无需登录/WAF 浏览器） ──────────────────────────────

BINANCE_LB_URL = (
    "https://www.binance.com/bapi/futures/v1/friendly/future/"
    "copy-trade/home-page/query-list"
)
BINANCE_CHART_URL = (
    "https://www.binance.com/bapi/futures/v1/public/future/"
    "copy-trade/lead-portfolio/chart-data"
)
# 昵称搜索最多扫描页数（每页 50，约覆盖榜单前 300 名）
BINANCE_SCAN_PAGES = 6


def _binance_item(row: dict) -> dict:
    """榜单条目 → 后台搜索结果结构（字段与 Gate 搜索保持一致）。"""
    cur = int(row.get("currentCopyCount") or 0)
    mx = int(row.get("maxCopyCount") or 0)
    return {
        "leader_id": str(row.get("leadPortfolioId") or ""),
        "nick": str(row.get("nickname") or ""),
        "roi_30d": round(float(row.get("roi") or 0), 2),
        "win_rate_all": round(float(row.get("winRate") or 0), 2),
        "max_drawdown": round(float(row.get("mdd") or 0), 2),
        "followers": cur,
        "is_follow": False,
        "is_full": bool(mx and cur >= mx),
        "hide_position": None if row.get("portfolioType") in (None, "PUBLIC") else True,
        "abstract": row.get("aiSummary"),
    }


async def _search_binance_leaders(keyword: str, page: int, page_size: int) -> dict:
    """币安带单员搜索：昵称走榜单扫描，纯数字按 portfolioId 精确校验。"""
    import httpx

    from api.core.config import get_settings

    kw = (keyword or "").strip()
    if not kw:
        return {"ok": False, "message": "请输入昵称或 portfolioId", "items": []}
    settings = get_settings()
    client_kwargs: dict = {
        "timeout": httpx.Timeout(25.0),
        "headers": {
            "Content-Type": "application/json",
            "clienttype": "web",
            "lang": "zh-CN",
            "User-Agent": "Mozilla/5.0",
            "Accept": "application/json",
        },
    }
    if settings.binance_proxy_url:
        client_kwargs["proxy"] = settings.binance_proxy_url

    async def fetch_page(client: httpx.AsyncClient, nickname: str, page_no: int) -> list[dict]:
        resp = await client.post(
            BINANCE_LB_URL,
            json={
                "pageNumber": page_no,
                "pageSize": 50,
                "timeRange": "30D",
                "dataType": "ROI",
                "hideFull": False,
                "nickname": nickname,
                "order": "DESC",
                "portfolioType": "PUBLIC",
                "groupType": "ALL",
            },
        )
        resp.raise_for_status()
        return ((resp.json() or {}).get("data") or {}).get("list") or []

    try:
        async with httpx.AsyncClient(**client_kwargs) as client:
            if kw.isdigit():
                resp = await client.get(
                    BINANCE_CHART_URL,
                    params={"dataType": "ROI", "portfolioId": kw, "timeRange": "30D"},
                )
                data = (resp.json() or {}).get("data") or [] if resp.status_code == 200 else []
                nonzero = any(abs(float(r.get("value") or 0)) > 0 for r in data if isinstance(r, dict))
                if not nonzero:
                    return {
                        "ok": False,
                        "message": "未找到该 portfolioId（收益曲线全为 0），请确认 ID",
                        "items": [],
                    }
                # 尝试在榜单中补全昵称与指标
                hit: dict | None = None
                for p in range(1, BINANCE_SCAN_PAGES + 1):
                    try:
                        rows = await fetch_page(client, "", p)
                    except Exception:  # noqa: BLE001 单页失败跳过，避免整体失败
                        rows = []
                    if not rows:
                        break
                    for row in rows:
                        if str(row.get("leadPortfolioId")) == kw:
                            hit = row
                            break
                    if hit:
                        break
                    await asyncio.sleep(0.25)
                if hit is not None:
                    return {
                        "ok": True,
                        "keyword": kw,
                        "items": [_binance_item(hit)],
                        "page": 1,
                        "page_size": 1,
                        "source": "binance-id",
                        "message": "按 portfolioId 精确命中",
                    }
                roi30 = round(float(data[-1].get("value") or 0), 2) if data else 0.0
                return {
                    "ok": True,
                    "keyword": kw,
                    "items": [
                        {
                            "leader_id": kw,
                            "nick": "（榜单外，昵称由回填任务自动获取）",
                            "roi_30d": roi30,
                            "win_rate_all": 0.0,
                            "max_drawdown": 0.0,
                            "followers": 0,
                            "is_follow": False,
                            "is_full": False,
                            "hide_position": None,
                        }
                    ],
                    "page": 1,
                    "page_size": 1,
                    "source": "binance-chart",
                    "message": "该交易员不在榜单前列，指标仅含官方 30 天收益率；可直接设为数据源",
                }

            # 昵称搜索：先按昵称精确请求，再空昵称扫描 + 本地模糊过滤
            items: list[dict] = []
            seen: set[str] = set()
            try:
                rows = await fetch_page(client, kw, 1)
            except Exception:  # noqa: BLE001
                rows = []
            for row in rows:
                pid = str(row.get("leadPortfolioId") or "")
                if pid and pid not in seen:
                    seen.add(pid)
                    items.append(_binance_item(row))
            if not items:
                for p in range(1, BINANCE_SCAN_PAGES + 1):
                    try:
                        rows = await fetch_page(client, "", p)
                    except Exception:  # noqa: BLE001 单页失败跳过
                        rows = []
                    if not rows:
                        break
                    for row in rows:
                        nick = str(row.get("nickname") or "")
                        pid = str(row.get("leadPortfolioId") or "")
                        if pid and pid not in seen and kw.lower() in nick.lower():
                            seen.add(pid)
                            items.append(_binance_item(row))
                    if len(items) >= page_size:
                        break
                    await asyncio.sleep(0.25)
    except Exception as exc:  # noqa: BLE001
        return {
            "ok": False,
            "message": f"币安搜索失败：{type(exc).__name__} {exc}".strip(),
            "items": [],
        }

    if not items:
        return {
            "ok": False,
            "message": (
                f"榜单前 {BINANCE_SCAN_PAGES * 50} 名内未找到「{kw}」。"
                "币安无公开昵称搜索接口，可改用 portfolioId 精确导入"
                "（从详情页 URL lead-details/{portfolioId} 获取）"
            ),
            "items": [],
        }
    return {
        "ok": True,
        "keyword": kw,
        "items": items[:page_size],
        "page": page,
        "page_size": page_size,
        "source": "binance-leaderboard",
        "message": f"在币安榜单前 {BINANCE_SCAN_PAGES * 50} 名中找到 {len(items)} 个匹配",
    }


# ── OKX 公开搜索（无需登录） ─────────────────────────────────────────

# 昵称模糊匹配最多扫描页数（每页 20，约覆盖榜单前 180 名）
OKX_SCAN_PAGES = 9


def _okx_looks_like_id(text: str) -> bool:
    """uniqueName 形态：8~64 位字母数字（榜单为 16 位大写十六进制，也有纯数字）。"""
    return bool(re.fullmatch(r"[0-9A-Za-z]{8,64}", text or ""))


async def _okx_pooled_ids(trader_ids: list[str]) -> set[str]:
    """查询已在待选池/已上架的 OKX trader_id（用于搜索结果的「已入池」状态）。"""
    if not trader_ids:
        return set()
    from sqlalchemy import select

    from api.db.session import get_session_factory
    from api.models.signal import Trader

    try:
        async with get_session_factory()() as db:
            rows = await db.execute(
                select(Trader.trader_id).where(
                    Trader.exchange == "okx", Trader.trader_id.in_(trader_ids)
                )
            )
            return set(rows.scalars().all())
    except Exception:  # noqa: BLE001 状态查询失败不影响搜索
        return set()


def _okx_item(trader, *, pooled: bool) -> dict:
    """OkxRawTrader → 搜索结果（字段与 Gate/币安保持一致）。"""
    return {
        "leader_id": trader.trader_id,
        "nick": trader.name or trader.trader_id,
        "roi_30d": round(float(trader.roi_30d or 0), 2),
        "win_rate_all": round(float(trader.win_rate_all or 0), 2),
        "max_drawdown": round(float(trader.max_drawdown or 0), 2),
        "followers": int(trader.followers or 0),
        "is_follow": pooled,
        "is_full": False,
        "is_pooled": pooled,
        "hide_position": None,
        "abstract": None,
    }


async def _search_okx_leaders(keyword: str, page: int, page_size: int) -> dict:
    """OKX 带单员搜索：昵称走公开榜单模糊匹配，uniqueName 精确匹配。

    - 榜单顺序与发现任务同源（follow-rank），默认覆盖前 180 名
    - 榜单外但 uniqueName 合法的交易员仍可搜到并直接加入待选池（指标留待回填）
    """
    from api.services.scraper.adapters.okx import OkxRawTrader, OkxScraper

    kw = (keyword or "").strip()
    if not kw:
        return {"ok": False, "message": "请输入昵称或 uniqueName", "items": []}
    scraper = OkxScraper()
    try:
        ranked = await scraper.fetch_top_traders(pages=OKX_SCAN_PAGES)
        exact = [t for t in ranked if t.trader_id.lower() == kw.lower()]
        if exact:
            hits = exact
        else:
            hits = [t for t in ranked if kw.lower() in (t.name or "").lower()]
        if not hits and _okx_looks_like_id(kw):
            # 榜单外 uniqueName：精确校验该交易员是否存在
            info = await scraper.fetch_trader_info(kw)
            if info is not None:
                trade_data = await scraper.fetch_trade_data(kw) or {}
                try:
                    followers = int(float(str(info.get("followerNum") or 0)))
                except (TypeError, ValueError):
                    followers = 0
                try:
                    win_rate = round(float(str(trade_data.get("winRatio") or 0)) * 100, 2)
                except (TypeError, ValueError):
                    win_rate = 0.0
                hits = [OkxRawTrader(
                    trader_id=kw,
                    name=kw,
                    followers=followers,
                    win_rate_30d=win_rate,
                    win_rate_all=win_rate,
                )]
                hits[0].raw["off_board"] = True
    finally:
        await scraper.close()

    if not hits:
        return {
            "ok": False,
            "message": (
                f"未找到「{kw}」。OKX 支持昵称模糊匹配（榜单前 {OKX_SCAN_PAGES * 20} 名）"
                "或 uniqueName 精确查询（详情页 URL 中的 16 位 ID）"
            ),
            "items": [],
        }

    pooled = await _okx_pooled_ids([t.trader_id for t in hits])
    start = max(0, (max(1, page) - 1) * page_size)
    page_hits = hits[start:start + page_size]
    off_board = any((t.raw or {}).get("off_board") for t in page_hits)
    return {
        "ok": True,
        "keyword": kw,
        "items": [_okx_item(t, pooled=t.trader_id in pooled) for t in page_hits],
        "page": page,
        "page_size": page_size,
        "source": "okx-search",
        "message": (
            "该交易员不在榜单前 180 名，暂无可展示指标；设为数据源后仍会回填画像/平仓历史"
            if off_board
            else f"在 OKX 榜单前 {OKX_SCAN_PAGES * 20} 名中找到 {len(hits)} 个匹配"
        ),
    }
