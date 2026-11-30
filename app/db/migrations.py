"""Zero-config SQLite backup and in-place schema migration for desktop updates."""
from __future__ import annotations

import logging
import re
import sqlite3
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy import select, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

import app.models  # noqa: F401 - register all SQLAlchemy models on Base.metadata
from app.db.base import Base
from app.db.session import is_file_sqlite_url
from app.models import ScanAttempt, ScanBatch, ScanItem
from app.services.batch_service import sync_batch_status

logger = logging.getLogger('kk_scanner.migrations')

SCHEMA_VERSION = 1
MAX_BACKUPS = 5


def sqlite_path_from_url(database_url: str) -> Path | None:
    if not is_file_sqlite_url(database_url):
        return None
    raw = database_url[len('sqlite:///'):].split('?', 1)[0]
    return Path(raw)


def _safe_tag(value: str) -> str:
    cleaned = re.sub(r'[^A-Za-z0-9._-]+', '-', value.strip()).strip('-')
    return cleaned or 'unknown'


def backup_sqlite_database(db_path: Path, tag: str, max_backups: int = MAX_BACKUPS) -> Path | None:
    if not db_path.is_file() or db_path.stat().st_size == 0:
        return None
    backup_dir = db_path.parent / 'backups'
    backup_dir.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S')
    target = backup_dir / f'kk_scanner-{_safe_tag(tag)}-{timestamp}.db'
    suffix = 1
    while target.exists():
        suffix += 1
        target = backup_dir / f'kk_scanner-{_safe_tag(tag)}-{timestamp}-{suffix}.db'

    source_conn = sqlite3.connect(str(db_path))
    dest_conn = sqlite3.connect(str(target))
    try:
        source_conn.backup(dest_conn)
    finally:
        dest_conn.close()
        source_conn.close()

    backups = sorted(
        backup_dir.glob('kk_scanner-*.db'),
        key=lambda path: path.stat().st_mtime,
        reverse=True,
    )
    for stale in backups[max_backups:]:
        try:
            stale.unlink()
        except OSError:
            pass
    return target


def _sqlite_tables(connection) -> set[str]:
    rows = connection.execute(
        text("SELECT name FROM sqlite_master WHERE type='table'")
    ).fetchall()
    return {row[0] for row in rows}


def _sqlite_columns(connection, table_name: str) -> set[str]:
    rows = connection.execute(text(f'PRAGMA table_info("{table_name}")')).fetchall()
    return {row[1] for row in rows}


def ensure_sqlite_column(connection, table_name: str, column_name: str, ddl_type: str) -> None:
    """Idempotently add a column to an existing SQLite table for future upgrades."""
    if column_name not in _sqlite_columns(connection, table_name):
        connection.execute(text(f'ALTER TABLE "{table_name}" ADD COLUMN "{column_name}" {ddl_type}'))


def _migrate_to_v1(target_engine: Engine) -> None:
    with Session(target_engine) as db:
        batch_ids = list(db.scalars(select(ScanBatch.id)).all())
        for batch_id in batch_ids:
            sync_batch_status(db, batch_id)
        db.commit()


def _recover_interrupted_desktop_items(target_engine: Engine) -> None:
    now = datetime.now(timezone.utc)
    with Session(target_engine) as db:
        stalled_items = list(
            db.scalars(select(ScanItem).where(ScanItem.status == 'PROCESSING')).all()
        )
        if not stalled_items:
            return
        affected_batches: set[str] = set()
        for item in stalled_items:
            item.status = 'QUEUED'
            affected_batches.add(item.batch_id)
            if item.current_attempt_id:
                attempt = db.get(ScanAttempt, item.current_attempt_id)
                if attempt and attempt.status == 'PROCESSING':
                    attempt.status = 'FAILED'
                    attempt.failure_code = 'INTERRUPTED'
                    attempt.completed_at = now
        db.flush()
        for batch_id in affected_batches:
            sync_batch_status(db, batch_id)
        db.commit()


def ensure_database_ready(
    target_engine: Engine,
    database_url: str | None = None,
    *,
    app_version: str | None = None,
    is_desktop: bool = False,
) -> dict[str, object]:
    """Create missing tables and migrate an existing desktop SQLite DB without data loss."""
    url = database_url or str(target_engine.url)
    db_path = sqlite_path_from_url(url)

    if db_path is None:
        Base.metadata.create_all(bind=target_engine)
        return {'schema_version': SCHEMA_VERSION, 'backup_path': None}

    db_path.parent.mkdir(parents=True, exist_ok=True)
    had_existing_db = db_path.is_file() and db_path.stat().st_size > 0
    backup_path: Path | None = None

    with target_engine.connect() as conn:
        current_version = int(conn.execute(text('PRAGMA user_version')).scalar() or 0)
        existing_tables = _sqlite_tables(conn)

    if had_existing_db and existing_tables:
        safe_ver = _safe_tag(app_version) if app_version and app_version != 'dev' else None
        if current_version < SCHEMA_VERSION:
            tag = f'pre-app-{safe_ver}-v{SCHEMA_VERSION}' if safe_ver else f'pre-v{SCHEMA_VERSION}'
            backup_path = backup_sqlite_database(db_path, tag)
        elif safe_ver:
            backup_dir = db_path.parent / 'backups'
            if not list(backup_dir.glob(f'kk_scanner-pre-app-{safe_ver}*.db')):
                backup_path = backup_sqlite_database(db_path, f'pre-app-{safe_ver}')

    Base.metadata.create_all(bind=target_engine)

    if current_version < 1:
        _migrate_to_v1(target_engine)

    if current_version < SCHEMA_VERSION:
        with target_engine.begin() as conn:
            conn.execute(text(f'PRAGMA user_version = {SCHEMA_VERSION}'))
        logger.info('Database schema migrated from v%s to v%s', current_version, SCHEMA_VERSION)

    if is_desktop:
        _recover_interrupted_desktop_items(target_engine)

    return {'schema_version': SCHEMA_VERSION, 'backup_path': str(backup_path) if backup_path else None}
