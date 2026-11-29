# apikeyvault 模块（M1 T1.5/T1.6：绑定实时校验 + AES-256-GCM 加密落库）
from __future__ import annotations


from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from api.core.errors import ApiKeyError
from api.core.security import ApiKeyVault
from api.exchange_clients.base import ExchangeAdapter
from api.exchange_clients.registry import get_adapter
from api.models.bot import CopyBot
from api.models.user import ApiKey
from api.services.audit.service import AuditService

# 失败原因细分（验收门）
FAIL_REASONS = {
    "connect": "网络连接失败，请检查网络或交易所状态",
    "auth": "API Key/Secret/Passphrase 无效（鉴权失败）",
    "withdraw": "检测到提现权限，禁止绑定（合规红线）",
    "missing": "缺少交易权限",
}


def split_credentials(plain: str) -> tuple[str, str, str]:
    """解密后的凭据串：api_key\\napi_secret[\\npassphrase]（OKX/Bitget 需要 Passphrase）。"""
    parts = (plain or "").split("\n")
    api_key = parts[0] if parts else ""
    api_secret = parts[1] if len(parts) > 1 else ""
    passphrase = parts[2] if len(parts) > 2 else ""
    return api_key, api_secret, passphrase


def decrypt_credentials(vault_key_hex: str | None, row) -> tuple[str, str, str]:
    """解密 API Key 记录 → (key, secret, passphrase)。"""
    plain = ApiKeyVaultService(vault_key_hex).decrypt(
        row.ciphertext, row.nonce, row.tag, row.aad
    )
    return split_credentials(plain)


class ApiKeyVaultService:
    """API Key 保险库：AES-256-GCM，AAD 绑 user_id|exchange；解密后即用即丢。"""

    def __init__(self, key_hex: str | None = None) -> None:
        self._vault = ApiKeyVault(key_hex)

    def encrypt(self, plaintext: str, aad: str) -> tuple[str, str, str, str]:
        return self._vault.encrypt(plaintext, aad)

    def decrypt(self, ciphertext: str, nonce: str, tag: str, aad_b64: str) -> str:
        return self._vault.decrypt(ciphertext, nonce, tag, aad_b64)


class ApiKeyService:
    """API Key 绑定/解绑（T1.5：ExchangeAdapter 实时校验；拒提现）。"""

    def __init__(self, db: AsyncSession, vault: ApiKeyVaultService, audit: AuditService) -> None:
        self.db = db
        self.vault = vault
        self.audit = audit

    async def bind(
        self,
        *,
        user_id: int,
        exchange: str,
        api_key: str,
        api_secret: str,
        passphrase: str = "",
        label: str = "",
        adapter: ExchangeAdapter | None = None,
        ip: str | None = None,
    ) -> ApiKey:
        """实时校验（test_connect → permissions → withdraw 拒绝）→ AES-256-GCM 入库。"""
        # 0. 套餐权益：可连接交易所账户数（无订阅 / 超限直接拒绝）
        from api.services.billing.entitlements import assert_exchange_account_quota

        await assert_exchange_account_quota(self.db, user_id)

        adapter = adapter or get_adapter(exchange)
        api_key = (api_key or "").strip()
        api_secret = (api_secret or "").strip()
        passphrase = (passphrase or "").strip()
        if getattr(adapter, "requires_passphrase", False) and not passphrase:
            raise ApiKeyError(f"{exchange.upper()} 需要填写 API Passphrase（创建 API 时设置的口令）")

        # 1. 连通性
        try:
            connected = await adapter.test_connect(api_key, api_secret, passphrase)
        except Exception:
            raise ApiKeyError(FAIL_REASONS["connect"]) from None
        if not connected:
            raise ApiKeyError(FAIL_REASONS["auth"])

        # 2. 权限校验：read=1 AND trade=1 AND withdraw=0（红线）
        try:
            perms = await adapter.check_permissions(api_key, api_secret, passphrase)
        except Exception:
            # ★ 币安权限接口异常必须给出可读失败原因（此前直接 500）
            raise ApiKeyError(FAIL_REASONS["connect"]) from None
        if perms.get("withdraw"):
            raise ApiKeyError(FAIL_REASONS["withdraw"])
        if not perms.get("trade"):
            raise ApiKeyError(FAIL_REASONS["missing"])

        # 3. 加密落库（AAD 绑 user_id|exchange；api_key/secret/passphrase 一起加密）
        aad = f"{user_id}|{exchange}"
        combined = f"{api_key}\n{api_secret}" + (f"\n{passphrase}" if passphrase else "")
        ciphertext, nonce, tag, aad_b64 = self.vault.encrypt(combined, aad)

        # ★ 多账户扩容：同一交易所允许绑定多个 API Key（子账户/多账户并行跟单）
        record = ApiKey(
            user_id=user_id,
            exchange=exchange,
            label=(label or "").strip() or None,
            ciphertext=ciphertext,
            nonce=nonce,
            tag=tag,
            aad=aad_b64,
            status="active",
        )
        self.db.add(record)
        await self.db.commit()
        await self.db.refresh(record)

        await self.audit.log(
            actor_id=user_id,
            action="apikey.bind",
            target_type="apikey",
            target_id=record.id,
            after={"exchange": exchange, "permissions": perms},
            ip=ip,
        )
        return record

    async def unbind(self, user_id: int, key_id: int, ip: str | None = None) -> None:
        record = await self.db.get(ApiKey, key_id)
        if record is None or record.user_id != user_id:
            raise ApiKeyError("未找到该 API 绑定")
        # ★ 被机器人引用的 Key 禁止解绑：copy_bots.api_key_id 外键无级联，
        #   直接删会 ForeignKeyViolation → 500；且解绑后机器人无法下单，必须先处理机器人
        in_use = (
            await self.db.execute(
                select(CopyBot.id).where(CopyBot.api_key_id == key_id).limit(1)
            )
        ).scalar_one_or_none()
        if in_use is not None:
            raise ApiKeyError("该 API Key 正在被跟单机器人使用，请先删除或更换机器人后再解绑")
        exchange = record.exchange
        await self.db.delete(record)
        await self.db.commit()
        await self.audit.log(
            actor_id=user_id,
            action="apikey.unbind",
            target_type="apikey",
            target_id=record.id,
            after={"exchange": exchange},
            ip=ip,
        )
