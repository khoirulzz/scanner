"""Shared batch helpers for daily code sequences and status synchronization."""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.models import ScanBatch, ScanItem

TERMINAL_ITEM_STATUSES = frozenset({'EXTRACTED', 'REVIEW_REQUIRED', 'APPROVED', 'FAILED'})


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def next_daily_code(db: Session, column, prefix: str) -> str:
    """Return the next monotonic ``PREFIX-NNNN`` code without colliding after deletions."""
    existing_codes = db.scalars(select(column).where(column.like(f'{prefix}-%'))).all()
    max_seq = 0
    for code in existing_codes:
        suffix = str(code).rsplit('-', 1)[-1]
        if suffix.isdigit():
            max_seq = max(max_seq, int(suffix))
    return f'{prefix}-{max_seq + 1:04d}'


def compute_batch_status(statuses: list[str]) -> str:
    if 'PROCESSING' in statuses:
        return 'PROCESSING'
    if 'QUEUED' in statuses:
        return 'PAUSED' if any(status in TERMINAL_ITEM_STATUSES for status in statuses) else 'QUEUED'
    if statuses and all(status == 'FAILED' for status in statuses):
        return 'FAILED'
    return 'COMPLETED'


def sync_batch_status(db: Session, batch_id: str) -> str | None:
    batch = db.get(ScanBatch, batch_id)
    if not batch:
        return None
    statuses = list(db.scalars(select(ScanItem.status).where(ScanItem.batch_id == batch_id)).all())
    if not statuses:
        return None
    next_status = compute_batch_status(statuses)
    batch.status = next_status
    if next_status in {'COMPLETED', 'FAILED'}:
        batch.completed_at = batch.completed_at or utcnow()
    else:
        batch.completed_at = None
    return next_status
