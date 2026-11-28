# 后台工单处理（P1：客服入口）
from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel
from sqlalchemy import select

from api.deps import DbDep, require_admin
from api.models.support import SupportTicket

router = APIRouter(prefix="/support", tags=["admin-support"])


class TicketReplyIn(BaseModel):
    status: Literal["open", "processing", "closed"] = "closed"
    reply: str | None = None


@router.get("/tickets")
async def list_tickets(
    status: str | None = None, limit: int = Query(50, ge=1, le=200),
    db: DbDep = None, _admin=Depends(require_admin),
) -> dict:
    stmt = select(SupportTicket).order_by(SupportTicket.id.desc()).limit(limit)
    if status:
        stmt = stmt.where(SupportTicket.status == status)
    rows = (await db.execute(stmt)).scalars().all()
    return {
        "items": [
            {
                "id": t.id,
                "user_id": t.user_id,
                "category": t.category,
                "subject": t.subject,
                "content": t.content,
                "status": t.status,
                "reply": t.reply,
                "created_at": t.created_at.isoformat() if t.created_at else None,
            }
            for t in rows
        ]
    }


@router.patch("/tickets/{ticket_id}")
async def reply_ticket(
    ticket_id: int, body: TicketReplyIn, db: DbDep = None, _admin=Depends(require_admin),
) -> dict:
    from api.core.errors import NotFoundError

    ticket = await db.get(SupportTicket, ticket_id)
    if ticket is None:
        raise NotFoundError("工单不存在")
    ticket.status = body.status
    if body.reply is not None:
        ticket.reply = body.reply
    await db.commit()
    return {"id": ticket.id, "status": ticket.status}
