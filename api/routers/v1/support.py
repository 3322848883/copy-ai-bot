# support 路由（P1：客服工单）
from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from pydantic import BaseModel, Field
from sqlalchemy import select

from api.deps import DbDep, get_current_user
from api.models.support import SupportTicket

router = APIRouter(prefix="/support", tags=["support"])

CATEGORIES = ("api", "billing", "trade", "account", "other")


class TicketIn(BaseModel):
    category: str = Field(default="other", max_length=32)
    subject: str = Field(min_length=2, max_length=120)
    content: str = Field(min_length=5, max_length=5000)


@router.post("/tickets", status_code=201)
async def create_ticket(
    body: TicketIn, db: DbDep = None, user_id: int = Depends(get_current_user),
) -> dict:
    category = body.category if body.category in CATEGORIES else "other"
    ticket = SupportTicket(
        user_id=user_id, category=category,
        subject=body.subject.strip(), content=body.content.strip(), status="open",
    )
    db.add(ticket)
    await db.commit()
    await db.refresh(ticket)
    return {"id": ticket.id, "status": ticket.status, "message": "工单已提交，客服会尽快回复"}


@router.get("/tickets")
async def list_tickets(
    limit: int = Query(20, ge=1, le=100), db: DbDep = None,
    user_id: int = Depends(get_current_user),
) -> dict:
    rows = (
        await db.execute(
            select(SupportTicket)
            .where(SupportTicket.user_id == user_id)
            .order_by(SupportTicket.id.desc())
            .limit(limit)
        )
    ).scalars().all()
    return {
        "items": [
            {
                "id": t.id,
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
